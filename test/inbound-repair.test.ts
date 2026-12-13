import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import type { AdminJobs, InboundReplayResult, Mailbox } from "../shared/api";
import { handleInbound } from "../workers/email/inbound";
import {
	handleInboundRepairBatch,
	handleInboundRepairDeadLetters,
	INBOUND_REPAIR_DLQ,
	INBOUND_REPAIR_QUEUE,
	type InboundRepairJob,
} from "../workers/email/repair";
import { getMailbox } from "../workers/mailbox/MailboxDO";
import { getRegistry } from "../workers/registry/RegistryDO";
import { eml, inbound, makeMailbox, PNG } from "./helpers";

const call = (path: string, init?: RequestInit) => exports.default.fetch(new Request(`http://localhost${path}`, init));

/** R2 that refuses attachment uploads, so filing fails after the raw copy is stored. */
function attachmentsFail(): R2Bucket {
	return {
		put: (key: string, value: unknown, options?: R2PutOptions) =>
			key.includes("/attachments/") ? Promise.reject(new Error("R2 attachment upload failed")) : env.BUCKET.put(key, value as never, options),
		get: (key: string) => env.BUCKET.get(key),
		head: (key: string) => env.BUCKET.head(key),
		delete: (keys: string | string[]) => env.BUCKET.delete(keys),
		list: (options?: R2ListOptions) => env.BUCKET.list(options),
	} as unknown as R2Bucket;
}

function captureQueue(fail = false) {
	const sent: InboundRepairJob[] = [];
	const queue = {
		send: async (job: InboundRepairJob) => {
			if (fail) throw new Error("Queue unavailable");
			sent.push(job);
		},
	} as unknown as Queue;
	return { queue, sent };
}

function batch(queue: string, jobs: unknown[], attempts = 1) {
	const messages = jobs.map((body, i) => ({ id: `q${i}`, body, attempts, timestamp: new Date(), ack: vi.fn(), retry: vi.fn() }));
	return { batch: { queue, messages, ackAll: vi.fn(), retryAll: vi.fn() } as unknown as MessageBatch<unknown>, messages };
}

const withAttachment = (mb: Mailbox, messageId: string, raw?: string) =>
	inbound(
		raw ??
			eml({
				to: mb.address,
				messageId,
				text: "See attached",
				attachments: [{ filename: "a.png", mimeType: "image/png", content: PNG }],
			}),
		mb.address,
	);

const objects = async (mb: Mailbox) => (await env.BUCKET.list({ prefix: `mailboxes/${mb.id}/` })).objects.map((o) => o.key);

/** Accepts a message whose filing fails and returns the repair job it queued. */
async function acceptWithRepair(mb: Mailbox, messageId: string, raw?: string): Promise<InboundRepairJob> {
	const { queue, sent } = captureQueue();
	const { message, rejected } = withAttachment(mb, messageId, raw);
	await handleInbound(message, { ...env, BUCKET: attachmentsFail(), INBOUND_REPAIR: queue });
	expect(rejected).toEqual([]);
	expect(sent).toHaveLength(1);
	return sent[0]!;
}

describe("inbound repair", () => {
	it("accepts a message whose filing fails once the raw copy is stored, then files it from the queue", async () => {
		const mb = await makeMailbox();
		const job = await acceptWithRepair(mb, "repair-1@x.test");

		expect(job.mailboxId).toBe(mb.id);
		expect(await objects(mb)).toEqual([job.rawKey]);
		expect(await getMailbox(env, mb.id).hasMessageRow(job.id)).toBe(false);
		const pending = await call("/api/admin/jobs").then((r) => r.json<AdminJobs>());
		expect(pending.inbound.counts.pending).toBeGreaterThanOrEqual(1);

		const { batch: b, messages } = batch(INBOUND_REPAIR_QUEUE, [job]);
		await handleInboundRepairBatch(b, env);

		expect(messages[0]!.ack).toHaveBeenCalled();
		expect(messages[0]!.retry).not.toHaveBeenCalled();
		expect(await getMailbox(env, mb.id).hasMessageRow(job.id)).toBe(true);
		const keys = await objects(mb);
		expect(keys).toContain(job.rawKey);
		expect(keys.some((key) => key.includes("/attachments/"))).toBe(true);
		expect(await getRegistry(env).getInboundRepair(job.id)).toBeNull();
	});

	it("keeps the filed message's raw copy when the queue redelivers a finished job", async () => {
		const mb = await makeMailbox();
		const job = await acceptWithRepair(mb, "repair-redeliver@x.test");
		await handleInboundRepairBatch(batch(INBOUND_REPAIR_QUEUE, [job]).batch, env);
		const again = batch(INBOUND_REPAIR_QUEUE, [job]);
		await handleInboundRepairBatch(again.batch, env);

		expect(again.messages[0]!.ack).toHaveBeenCalled();
		expect(await env.BUCKET.head(job.rawKey)).not.toBeNull();
		const stored = (await objects(mb)).filter((key) => key.endsWith("/raw.eml"));
		expect(stored).toEqual([job.rawKey]);
	});

	it("drops the extra raw copy when Email Routing redelivers a message the repair already filed", async () => {
		const mb = await makeMailbox();
		// A redelivery carries the same bytes; eml() picks a new date and boundary per call.
		const raw = eml({
			to: mb.address,
			messageId: "repair-dup@x.test",
			attachments: [{ filename: "a.png", mimeType: "image/png", content: PNG }],
		});
		const job = await acceptWithRepair(mb, "repair-dup@x.test", raw);
		await handleInboundRepairBatch(batch(INBOUND_REPAIR_QUEUE, [job]).batch, env);

		const { message, rejected } = withAttachment(mb, "repair-dup@x.test", raw);
		await handleInbound(message, env);
		expect(rejected).toEqual([]);
		expect((await objects(mb)).filter((key) => key.endsWith("/raw.eml"))).toEqual([job.rawKey]);
	});

	it("retries with backoff while filing still fails", async () => {
		const mb = await makeMailbox();
		const job = await acceptWithRepair(mb, "repair-retry@x.test");
		const { batch: b, messages } = batch(INBOUND_REPAIR_QUEUE, [job], 3);
		await handleInboundRepairBatch(b, { ...env, BUCKET: attachmentsFail() });

		expect(messages[0]!.ack).not.toHaveBeenCalled();
		expect(messages[0]!.retry).toHaveBeenCalledWith({ delaySeconds: 120 });
		expect(await env.BUCKET.head(job.rawKey)).not.toBeNull();
		await getRegistry(env).resolveInboundRepair(job.id);
	});

	it("parks dead letters for an admin to replay", async () => {
		const mb = await makeMailbox();
		const job = await acceptWithRepair(mb, "repair-dlq@x.test");
		await handleInboundRepairDeadLetters(batch(INBOUND_REPAIR_DLQ, [job]).batch, env);

		const jobs = await call("/api/admin/jobs").then((r) => r.json<AdminJobs>());
		const row = jobs.inbound.failed.find((entry) => entry.id === job.id);
		expect(row).toMatchObject({ mailboxId: mb.id, address: mb.address, status: "failed", error: "R2 attachment upload failed" });

		const res = await call(`/api/admin/inbound/${job.id}/replay`, { method: "POST" });
		expect(res.status).toBe(200);
		expect(await res.json<InboundReplayResult>()).toEqual({ status: "stored", error: null });
		expect(await getMailbox(env, mb.id).hasMessageRow(job.id)).toBe(true);
		expect(await getRegistry(env).getInboundRepair(job.id)).toBeNull();
	});

	it("discards a parked message and its raw copy", async () => {
		const mb = await makeMailbox();
		const job = await acceptWithRepair(mb, "repair-discard@x.test");
		await handleInboundRepairDeadLetters(batch(INBOUND_REPAIR_DLQ, [job]).batch, env);

		const res = await call(`/api/admin/inbound/${job.id}`, { method: "DELETE" });
		expect(res.status).toBe(204);
		expect(await env.BUCKET.head(job.rawKey)).toBeNull();
		expect(await getRegistry(env).getInboundRepair(job.id)).toBeNull();
	});

	it("marks a job lost when its mailbox is gone", async () => {
		const mb = await makeMailbox();
		const job = await acceptWithRepair(mb, "repair-lost@x.test");
		const deleted = await getRegistry(env).deleteMailbox(mb.id);
		expect(deleted.ok).toBe(true);
		const { batch: b, messages } = batch(INBOUND_REPAIR_QUEUE, [job]);
		await handleInboundRepairBatch(b, env);

		expect(messages[0]!.ack).toHaveBeenCalled();
		const jobs = await call("/api/admin/jobs").then((r) => r.json<AdminJobs>());
		expect(jobs.inbound.failed.find((entry) => entry.id === job.id)).toMatchObject({ error: "Mailbox no longer exists", address: null });
		await getRegistry(env).resolveInboundRepair(job.id);
	});
});

describe("inbound without a repair path", () => {
	it("rethrows and keeps nothing when no repair queue is bound", async () => {
		const mb = await makeMailbox();
		const { message } = withAttachment(mb, "norepair@x.test");
		const unbound = { ...env, BUCKET: attachmentsFail() } as Env;
		delete (unbound as Partial<Env>).INBOUND_REPAIR;
		await expect(handleInbound(message, unbound)).rejects.toThrow("R2 attachment upload failed");
		expect(await objects(mb)).toEqual([]);
	});

	it("rethrows and keeps nothing when the repair job cannot be queued", async () => {
		const mb = await makeMailbox();
		const { queue } = captureQueue(true);
		const { message } = withAttachment(mb, "queue-down@x.test");
		await expect(handleInbound(message, { ...env, BUCKET: attachmentsFail(), INBOUND_REPAIR: queue })).rejects.toThrow(
			"R2 attachment upload failed",
		);
		expect(await objects(mb)).toEqual([]);
		const jobs = await call("/api/admin/jobs").then((r) => r.json<AdminJobs>());
		expect(jobs.inbound.failed.some((entry) => entry.mailboxId === mb.id)).toBe(false);
		expect(jobs.inbound.counts.pending).toBe(0);
	});

	it("rethrows without queueing when the raw copy cannot be stored", async () => {
		const mb = await makeMailbox();
		const { queue, sent } = captureQueue();
		const { message } = withAttachment(mb, "raw-down@x.test");
		const bucket = { ...attachmentsFail(), put: () => Promise.reject(new Error("R2 down")) } as unknown as R2Bucket;
		await expect(handleInbound(message, { ...env, BUCKET: bucket, INBOUND_REPAIR: queue })).rejects.toThrow("R2 down");
		expect(sent).toEqual([]);
		expect(await objects(mb)).toEqual([]);
	});
});
