import { domainOf, normalizeAddress } from "../../shared/address";
import { contentHash } from "../lib/hash";
import { INLINE_HTML_LIMIT, messageKeys, TEXT_LIMIT } from "../mailbox/keys";
import { getMailbox, MAX_REFERENCES, type IngestInput, type IngestResult } from "../mailbox/MailboxDO";
import { SystemLabel } from "../mailbox/schema";
import { notifyNewMail } from "../push/notify";
import { getRegistry } from "../registry/RegistryDO";
import type { Mailbox } from "../../shared/api";
import type { InboundRepairJob } from "./repair";
import { htmlToText, isNoReplyAddress, parseMessage, TRUSTED_AUTHSERV_ID, type ParsedMessage } from "./parse";
import { parseDeliveryReport } from "./dsn";
import { notifyReplyWebhook } from "./reply-webhook";
import { splitSubaddress } from "./subaddress";

export { INLINE_HTML_LIMIT, messageKeys };

/** Email Routing caps messages at 25 MiB; refuse anything bigger before reading it. */
export const MAX_INBOUND_BYTES = 25 * 1024 * 1024;
/** A Date header further in the future than this is treated as bogus. */
const MAX_CLOCK_SKEW_MS = 24 * 60 * 60 * 1000;

/** The parts of Email Routing's message object we use, so tests can pass a fake one. */
export type InboundMessage = Pick<ForwardableEmailMessage, "from" | "to" | "raw" | "rawSize" | "setReject">;


/** Who a message is for and where its raw bytes live, decided once when Email Routing hands it over. */
export interface InboundEnvelope {
	/** The internal message ID; the raw object lives at `messageKeys(mailbox.id, id).raw`. */
	id: string;
	mailbox: Mailbox;
	/** SMTP envelope sender, the fallback when the MIME has no usable From. */
	from: string;
	/** SMTP envelope recipient, including any plus tag. */
	to: string;
	/** The resolved address without the plus tag. */
	deliveredTo: string;
	receivedAt: number;
}

export type IngestOutcome = "stored" | "duplicate" | "full";

/**
 * Entry point for mail delivered by Cloudflare Email Routing: check the
 * recipient, keep the raw message in R2, then file it in the mailbox.
 *
 * Throwing makes Email Routing report a temporary failure so the sender retries;
 * that is what happens until the raw message is in R2. After that, a failed
 * filing is handed to the inbound repair queue (when bound) and the message is
 * accepted, so recovery no longer depends on the sender's retry schedule.
 */
export async function handleInbound(message: InboundMessage, env: Env, ctx?: Pick<ExecutionContext, "waitUntil">): Promise<void> {
	if (message.rawSize > MAX_INBOUND_BYTES) {
		message.setReject("Message too large");
		return;
	}

	const recipient = splitSubaddress(message.to);
	// Exact mailbox, then an alias, then the domain's catch-all; null rejects as before.
	const resolved = await getRegistry(env).resolveRecipient(recipient.address);
	if (!resolved) {
		message.setReject("Unknown recipient");
		return;
	}

	const raw = new Uint8Array(await new Response(message.raw).arrayBuffer());
	const hash = await contentHash(raw);
	const envelope: InboundEnvelope = {
		id: crypto.randomUUID(),
		mailbox: resolved.mailbox,
		from: message.from,
		to: message.to,
		deliveredTo: resolved.deliveredTo,
		receivedAt: Date.now(),
	};
	const rawKey = messageKeys(envelope.mailbox.id, envelope.id).raw;
	// Until this succeeds nothing is kept, so a failure here is the sender's to retry.
	await env.BUCKET.put(rawKey, raw, { httpMetadata: { contentType: "message/rfc822" } });

	let outcome: IngestOutcome;
	try {
		outcome = await ingestRaw(env, raw, hash, envelope, ctx);
	} catch (err) {
		const queued = await queueRepair(env, envelope, hash, raw.byteLength, err);
		if (queued) return;
		await env.BUCKET.delete(rawKey).catch(() => {});
		throw err;
	}
	if (outcome === "duplicate") await env.BUCKET.delete(rawKey);
	if (outcome === "full") {
		await env.BUCKET.delete(rawKey);
		// A permanent refusal, so the sender gets a bounce instead of silent loss.
		message.setReject("Mailbox is full");
	}
}

/**
 * Hands a message whose raw bytes are already in R2 to the repair queue. False
 * when no queue is bound or the send failed; the caller then lets the sender retry.
 */
async function queueRepair(env: Env, envelope: InboundEnvelope, hash: string, size: number, cause: unknown): Promise<boolean> {
	const queue = env.INBOUND_REPAIR as Queue<InboundRepairJob> | undefined;
	if (!queue) return false;
	const job: InboundRepairJob = {
		v: 1,
		id: envelope.id,
		mailboxId: envelope.mailbox.id,
		rawKey: messageKeys(envelope.mailbox.id, envelope.id).raw,
		envelopeFrom: envelope.from,
		envelopeTo: envelope.to,
		deliveredTo: envelope.deliveredTo,
		receivedAt: envelope.receivedAt,
		contentHash: hash,
		size,
	};
	const error = errorText(cause);
	const registry = getRegistry(env);
	// Only for the admin view; the queue message is what carries the work. Written
	// first so a fast consumer's resolve cannot be overtaken by this record.
	await registry.recordInboundRepair(job, "pending", error).catch((recordErr) => console.warn("Inbound repair record failed", errorText(recordErr)));
	try {
		await queue.send(job);
	} catch (sendErr) {
		console.error(JSON.stringify({ event: "inbound.repair_enqueue_failed", id: job.id, mailboxId: job.mailboxId, error, sendError: errorText(sendErr) }));
		await registry.resolveInboundRepair(job.id).catch(() => {});
		return false;
	}
	console.error(JSON.stringify({ event: "inbound.repair_queued", id: job.id, mailboxId: job.mailboxId, error }));
	return true;
}

export function errorText(err: unknown): string {
	return (err instanceof Error ? err.message : String(err)).slice(0, 500);
}

/**
 * Parses a raw message that is already in R2 at the envelope's raw key and files
 * it in the mailbox: the one write path for Email Routing, the repair queue and
 * an admin replay. The raw object belongs to the caller; on "duplicate" or
 * "full" the caller decides whether to delete it. Every other object this
 * uploads is removed again if filing fails.
 */
export async function ingestRaw(
	env: Env,
	raw: Uint8Array,
	hash: string,
	envelope: InboundEnvelope,
	ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<IngestOutcome> {
	const mailboxEntry = envelope.mailbox;
	const recipient = splitSubaddress(envelope.to);
	const receivedAt = envelope.receivedAt;
	const parsed = await parseMessage(raw, {
		// A blank or whitespace-only value must not fall back to the sender's first header.
		trustedAuthservId: env.AUTH_RESULTS_AUTHSERV_ID?.trim() || TRUSTED_AUTHSERV_ID,
	}).catch((err) => {
		console.warn("Unparseable message, storing as raw only", err);
		return unparseable(envelope);
	});

	const mailbox = getMailbox(env, mailboxEntry.id);
	// A bounce report is still stored like any other message; it also updates the
	// ledger for the message it names. Best-effort: never bounce or drop the report.
	// The mailbox also checks the reported recipient against the original message.
	const report = authenticatedReport(parsed);
	const recordReport = async () => {
		if (!report?.originalMessageId) return;
		try {
			await mailbox.recordDeliveryReport({
				originalMessageId: report.originalMessageId,
				reportMessageId: parsed.messageId,
				reports: report.recipients,
			});
		} catch (err) {
			console.warn("Delivery report failed", String(err));
		}
	};
	// A tagged reply also goes to the webhook. It may be a redelivery, so the receiver
	// should deduplicate by Message-ID.
	const handOff = async (fallbackId: string) => {
		if (!recipient.tag) return;
		const notified = notifyReplyWebhook(env, recipient.tag, parsed, fallbackId);
		if (ctx) ctx.waitUntil(notified);
		else await notified;
	};
	// Email Routing may redeliver, and a repair may run after the message was filed;
	// skip before uploading anything else. A redelivery has the same content hash.
	// A different message that reuses the Message-ID has a different hash and is
	// stored. A message with no Message-ID is identified by its bytes alone.
	const duplicate = parsed.messageId
		? await mailbox.hasMessage(parsed.messageId, hash)
		: await mailbox.hasContentHash(hash);
	if (duplicate) {
		await recordReport();
		await handOff(parsed.messageId ?? hash);
		return "duplicate";
	}

	const id = envelope.id;
	const keys = messageKeys(mailboxEntry.id, id);
	const attachments = parsed.attachments.map((a) => ({ ...a, id: crypto.randomUUID() }));
	const htmlInR2 = parsed.html !== null && parsed.html.length > INLINE_HTML_LIMIT;
	const uploaded = [...(htmlInR2 ? [keys.html] : []), ...attachments.map((a) => keys.attachment(a.id))];

	const input: IngestInput = {
		id,
		messageId: parsed.messageId,
		contentHash: hash,
		inReplyTo: parsed.inReplyTo,
		// A References header can be megabytes of tokens; keep only the window threading reads
		// before handing the message to the Durable Object.
		references: parsed.references.slice(-MAX_REFERENCES),
		from: parsed.from.address ? parsed.from : { name: "", address: normalizeAddress(envelope.from) },
		to: parsed.to,
		cc: parsed.cc,
		bcc: parsed.bcc,
		replyTo: parsed.replyTo,
		subject: parsed.subject,
		sentAt: parsed.sentAt !== null && parsed.sentAt <= receivedAt + MAX_CLOCK_SKEW_MS ? parsed.sentAt : receivedAt,
		receivedAt,
		// HTML-only mail gets a derived text version, for search and the plain-text fallback.
		text: (parsed.text ?? (parsed.html ? htmlToText(parsed.html) : null))?.slice(0, TEXT_LIMIT) || null,
		html: htmlInR2 ? null : parsed.html,
		htmlKey: htmlInR2 ? keys.html : null,
		rawKey: keys.raw,
		size: raw.byteLength,
		authResults: parsed.authResults,
		attachments: attachments.map(({ content: _content, ...a }) => ({ ...a, r2Key: keys.attachment(a.id) })),
		labelIds: [SystemLabel.INBOX, SystemLabel.UNREAD],
		deliveredTo: envelope.deliveredTo,
		automated: parsed.automated,
		deliveryReport: parsed.deliveryReport,
	};

	let result: IngestResult;
	try {
		await Promise.all([
			htmlInR2 ? env.BUCKET.put(keys.html, parsed.html!, { httpMetadata: { contentType: "text/html; charset=utf-8" } }) : null,
			...attachments.map((a) => env.BUCKET.put(keys.attachment(a.id), a.content, { httpMetadata: { contentType: a.mimeType } })),
		]);
		result = await mailbox.ingest(input);
	} catch (err) {
		if (uploaded.length) await env.BUCKET.delete(uploaded).catch(() => {});
		throw err;
	}
	if (result.status === "full") {
		if (uploaded.length) await env.BUCKET.delete(uploaded);
		return "full";
	}
	if (result.status === "duplicate") {
		if (uploaded.length) await env.BUCKET.delete(uploaded);
		await handOff(id);
		return "duplicate";
	}

	// The message is stored now: nothing below may fail the delivery or delete its files.
	await handOff(id).catch((err) => console.warn("Reply webhook failed", String(err)));
	await recordReport();
	await mailbox
		.autoReply({
			messageId: id,
			mailbox: { name: mailboxEntry.displayName, address: mailboxEntry.address },
			from: input.from,
			authResults: parsed.authResults,
			subject: parsed.subject,
			inReplyTo: parsed.inReplyTo,
			references: parsed.references.slice(-MAX_REFERENCES),
			automated: parsed.automated,
		})
		.catch((err) => console.warn("Vacation reply failed", String(err)));
	if (result.notify) {
		const notified = notifyNewMail(env, mailboxEntry, {
			threadId: result.threadId,
			from: input.from,
			subject: parsed.subject,
			snippet: result.notify.snippet,
			exclude: result.notify.exclude,
		});
		// Don't hold up delivery for push services; tests (no ctx) wait for it.
		if (ctx) ctx.waitUntil(notified);
		else await notified.catch((err) => console.warn("Push notification failed", String(err)));
	}
	return "stored";
}

/**
 * A delivery report may change a send outcome only when the receiving edge
 * authenticated its author. The From local part is sender-written, so check
 * the trusted DMARC verdict and require each reported recipient to belong to
 * the author's domain, the domain that would have produced the bounce.
 */
function authenticatedReport(parsed: ParsedMessage): ReturnType<typeof parseDeliveryReport> {
	if (!parsed.deliveryReport || !isNoReplyAddress(parsed.from.address)) return null;
	if (parsed.authResults?.dmarc !== "pass") return null;
	const report = parseDeliveryReport(parsed);
	if (!report) return null;
	const authorDomain = domainOf(parsed.from.address);
	const sameDomain = report.recipients.every((entry) => !entry.recipient || domainOf(entry.recipient) === authorDomain);
	return sameDomain ? report : null;
}

/** Fallback when MIME parsing fails: keep the message, readable via "Show original". */
function unparseable(message: Pick<InboundEnvelope, "from" | "to">): ParsedMessage {
	return {
		messageId: null,
		inReplyTo: null,
		references: [],
		from: { name: "", address: normalizeAddress(message.from) },
		to: [{ name: "", address: normalizeAddress(message.to) }],
		cc: [],
		bcc: [],
		replyTo: [],
		subject: "(message could not be displayed)",
		sentAt: null,
		receivedAt: null,
		text: "This message couldn't be read. Use “Show original” to see it as received.",
		html: null,
		attachments: [],
		authResults: null,
		autoSubmitted: null,
		automated: true,
		deliveryReport: false,
		labelHeader: null,
		statusFlags: null,
	};
}
