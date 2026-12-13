/** The queue failed inbound filings are handed to, and its dead-letter queue. */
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

/** Validates a queue message body; null for anything that is not a version-1 job. */
export function parseInboundRepairJob(body: unknown): InboundRepairJob | null {
	if (!body || typeof body !== "object") return null;
	const job = body as Partial<InboundRepairJob>;
	const strings = [job.id, job.mailboxId, job.rawKey, job.envelopeFrom, job.envelopeTo, job.deliveredTo, job.contentHash];
	if (job.v !== 1 || strings.some((value) => typeof value !== "string" || !value)) return null;
	if (typeof job.receivedAt !== "number" || typeof job.size !== "number") return null;
	return job as InboundRepairJob;
}

/** A short error message for logs and the admin view. */
export function errorText(err: unknown): string {
	return (err instanceof Error ? err.message : String(err)).slice(0, 500);
}
