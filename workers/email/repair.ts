import { getMailbox } from "../mailbox/MailboxDO";
import { getRegistry } from "../registry/RegistryDO";
import { errorText, ingestRaw, type IngestOutcome } from "./inbound";

/** The queue Email Routing failures are handed to, and its dead-letter queue. */
export const INBOUND_REPAIR_QUEUE = "cfw-mailbox-inbound-repair";
export const INBOUND_REPAIR_DLQ = "cfw-mailbox-inbound-repair-dlq";

/**
 * A message that was accepted from Email Routing and whose raw bytes are in R2,
 * but that could not be filed in its mailbox. Only pointers: the raw message can
 * be up to 25 MiB, far above a queue message.
 */
export interface InboundRepairJob {
	v: 1;
	/** Internal message ID chosen at receipt; keys every R2 object of the message. */
	id: string;
	/** Resolved at receipt, so a later alias or catch-all change cannot redirect it. */
	mailboxId: string;
	rawKey: string;
	envelopeFrom: string;
	envelopeTo: string;
	deliveredTo: string;
	receivedAt: number;
	contentHash: string;
	size: number;
}

export type RepairResult =
	| { status: "stored" }
	| { status: "duplicate" }
	/** Retrying may succeed: the mailbox is full or filing threw. */
	| { status: "retry"; error: string }
	/** Retrying cannot succeed: the raw message or the mailbox is gone. */
	| { status: "lost"; error: string };

/** Longest wait between queue retries; Cloudflare Queues caps a delay at 12 hours. */
const MAX_RETRY_DELAY_SECONDS = 60 * 60;

/**
 * Files one repair job through the same path as live delivery. The raw object is
 * deleted only when the message turns out to be a duplicate of one already filed.
 */
export async function repairInbound(env: Env, job: InboundRepairJob, ctx?: Pick<ExecutionContext, "waitUntil">): Promise<RepairResult> {
	const mailbox = await getRegistry(env).getMailbox(job.mailboxId);
	if (!mailbox) return { status: "lost", error: "Mailbox no longer exists" };
	const object = await env.BUCKET.get(job.rawKey);
	if (!object) return { status: "lost", error: "Raw message is missing from R2" };
	const raw = new Uint8Array(await object.arrayBuffer());

	let outcome: IngestOutcome;
	try {
		outcome = await ingestRaw(
			env,
			raw,
			job.contentHash,
			{ id: job.id, mailbox, from: job.envelopeFrom, to: job.envelopeTo, deliveredTo: job.deliveredTo, receivedAt: job.receivedAt },
			ctx,
		);
	} catch (err) {
		return { status: "retry", error: errorText(err) };
	}
	// The message was already accepted, so a full mailbox cannot bounce it any more;
	// keep it until space is freed or an admin discards it.
	if (outcome === "full") return { status: "retry", error: "Mailbox is full" };
	// A queue redelivery or replay of a job that was already filed finds its own
	// message; only a copy filed under another ID leaves this raw object unused.
	if (outcome === "duplicate" && !(await getMailbox(env, job.mailboxId).hasMessageRow(job.id))) {
		await env.BUCKET.delete(job.rawKey);
	}
	return outcome === "stored" ? { status: "stored" } : { status: "duplicate" };
}

/** Consumer for `cfw-mailbox-inbound-repair`. */
export async function handleInboundRepairBatch(batch: MessageBatch<unknown>, env: Env, ctx?: Pick<ExecutionContext, "waitUntil">): Promise<void> {
	const registry = getRegistry(env);
	for (const message of batch.messages) {
		const job = parseJob(message.body);
		if (!job) {
			console.error(JSON.stringify({ event: "inbound.repair_invalid", queueMessageId: message.id }));
			message.ack();
			continue;
		}
		const result = await repairInbound(env, job, ctx);
		const log = { id: job.id, mailboxId: job.mailboxId, attempts: message.attempts };
		if (result.status === "stored" || result.status === "duplicate") {
			console.log(JSON.stringify({ event: "inbound.repaired", ...log, status: result.status }));
			await registry.resolveInboundRepair(job.id).catch((err) => console.warn("Inbound repair resolve failed", errorText(err)));
			message.ack();
		} else if (result.status === "lost") {
			console.error(JSON.stringify({ event: "inbound.repair_lost", ...log, error: result.error }));
			await registry.recordInboundRepair(job, "failed", result.error).catch((err) => console.warn("Inbound repair record failed", errorText(err)));
			message.ack();
		} else {
			console.error(JSON.stringify({ event: "inbound.repair_retry", ...log, error: result.error }));
			await registry.recordInboundRepair(job, "pending", result.error).catch((err) => console.warn("Inbound repair record failed", errorText(err)));
			message.retry({ delaySeconds: Math.min(30 * 2 ** (message.attempts - 1), MAX_RETRY_DELAY_SECONDS) });
		}
	}
}

/**
 * Consumer for the dead-letter queue: the retries ran out. The raw message stays
 * in R2 and the job is parked in the directory for an admin to replay or discard.
 */
export async function handleInboundRepairDeadLetters(batch: MessageBatch<unknown>, env: Env): Promise<void> {
	const registry = getRegistry(env);
	for (const message of batch.messages) {
		const job = parseJob(message.body);
		if (job) {
			console.error(JSON.stringify({ event: "inbound.repair_dead_letter", id: job.id, mailboxId: job.mailboxId }));
			await registry.recordInboundRepair(job, "failed", null);
		}
		message.ack();
	}
}

function parseJob(body: unknown): InboundRepairJob | null {
	if (!body || typeof body !== "object") return null;
	const job = body as Partial<InboundRepairJob>;
	const strings = [job.id, job.mailboxId, job.rawKey, job.envelopeFrom, job.envelopeTo, job.deliveredTo, job.contentHash];
	if (job.v !== 1 || strings.some((value) => typeof value !== "string" || !value)) return null;
	if (typeof job.receivedAt !== "number" || typeof job.size !== "number") return null;
	return job as InboundRepairJob;
}
