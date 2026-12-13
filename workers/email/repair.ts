import { getRegistry } from "../registry/RegistryDO";
import { ingestRaw, type IngestRawResult } from "./inbound";
import { errorText, parseInboundRepairJob, type InboundRepairJob } from "./repair-job";

export type RepairResult =
	| { status: "stored" }
	| { status: "duplicate" }
	/** Retrying may succeed: the mailbox is full or filing threw. */
	| { status: "retry"; error: string }
	/** Retrying cannot succeed: the raw message or the mailbox is gone. */
	| { status: "lost"; error: string };

/** Longest wait between queue retries; Cloudflare Queues caps a delay at 12 hours. */
const MAX_RETRY_DELAY_SECONDS = 60 * 60;
/** What the admin view shows for a job whose queue retries ran out. */
const RETRIES_EXHAUSTED = "Repair retries ran out; see inbound.repair_retry in the Worker logs";

/** Files one repair job through the same path as live delivery. */
export async function repairInbound(env: Env, job: InboundRepairJob, ctx?: Pick<ExecutionContext, "waitUntil">): Promise<RepairResult> {
	const mailbox = await getRegistry(env).getMailbox(job.mailboxId);
	if (!mailbox) return { status: "lost", error: "Mailbox no longer exists" };
	const object = await env.BUCKET.get(job.rawKey);
	if (!object) return { status: "lost", error: "Raw message is missing from R2" };
	const bytes = new Uint8Array(await object.arrayBuffer());

	let result: IngestRawResult;
	try {
		result = await ingestRaw(
			env,
			{ id: job.id, mailbox, from: job.envelopeFrom, to: job.envelopeTo, deliveredTo: job.deliveredTo, receivedAt: job.receivedAt },
			{ bytes, hash: job.contentHash },
			ctx,
		);
	} catch (err) {
		return { status: "retry", error: errorText(err) };
	}
	// The message was already accepted, so a full mailbox cannot bounce it any more;
	// keep the raw copy until space is freed or an admin discards it.
	if (result.outcome === "full") return { status: "retry", error: "Mailbox is full" };
	if (result.rawUnused) await env.BUCKET.delete(job.rawKey);
	return result.outcome === "stored" ? { status: "stored" } : { status: "duplicate" };
}

/**
 * Consumer for the repair queue. The queue alone tracks pending work; the
 * directory is written only for a job that cannot be retried.
 */
export async function handleInboundRepairBatch(batch: MessageBatch<unknown>, env: Env, ctx?: Pick<ExecutionContext, "waitUntil">): Promise<void> {
	for (const message of batch.messages) {
		const job = parseInboundRepairJob(message.body);
		if (!job) {
			console.error(JSON.stringify({ event: "inbound.repair_invalid", queueMessageId: message.id }));
			message.ack();
			continue;
		}
		const result = await repairInbound(env, job, ctx);
		const log = { id: job.id, mailboxId: job.mailboxId, attempts: message.attempts };
		if (result.status === "stored" || result.status === "duplicate") {
			console.log(JSON.stringify({ event: "inbound.repaired", ...log, status: result.status }));
			message.ack();
		} else if (result.status === "lost") {
			console.error(JSON.stringify({ event: "inbound.repair_lost", ...log, error: result.error }));
			await getRegistry(env).recordInboundRepair(job, result.error);
			message.ack();
		} else {
			console.error(JSON.stringify({ event: "inbound.repair_retry", ...log, error: result.error }));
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
		const job = parseInboundRepairJob(message.body);
		if (job) {
			console.error(JSON.stringify({ event: "inbound.repair_dead_letter", id: job.id, mailboxId: job.mailboxId }));
			await registry.recordInboundRepair(job, RETRIES_EXHAUSTED);
		}
		message.ack();
	}
}
