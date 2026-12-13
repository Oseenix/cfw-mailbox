import type { AdminJobs, MailboxImportJobs, MailboxJobSummary, MailboxOutboxJobs } from "../../shared/api";
import { getMailbox } from "../mailbox/MailboxDO";
import { getRegistry } from "../registry/RegistryDO";

/** Mailboxes checked per request. More than this marks the view truncated. */
const MAILBOX_SCAN_LIMIT = 50;
/** Failed rows kept per source, so one noisy queue cannot crowd out the rest. */
const FAILED_ROW_LIMIT = 10;

/**
 * A bounded operations view: registry counts, plus one queue summary from at
 * most `MAILBOX_SCAN_LIMIT` mailboxes. It never walks every mailbox or row.
 */
export async function adminJobs(env: Env): Promise<AdminJobs> {
	const registry = getRegistry(env);
	const [inbound, backups, webhooks, directory] = await Promise.all([
		registry.inboundRepairJobView(FAILED_ROW_LIMIT),
		registry.backupJobView(FAILED_ROW_LIMIT),
		registry.webhookJobView(FAILED_ROW_LIMIT),
		registry.listMailboxAddresses(MAILBOX_SCAN_LIMIT),
	]);

	const summaries = await Promise.allSettled(
		directory.mailboxes.map(async (mailbox) => ({ mailbox, summary: await getMailbox(env, mailbox.id).jobSummary() })),
	);
	const importMailboxes: MailboxImportJobs[] = [];
	const outboxMailboxes: MailboxOutboxJobs[] = [];
	for (const settled of summaries) {
		if (settled.status === "rejected") {
			// One unavailable mailbox must not hide the rest of the deployment's work.
			console.warn("Mailbox job summary failed", String(settled.reason).slice(0, 300));
			continue;
		}
		const { mailbox, summary } = settled.value;
		appendImports(importMailboxes, mailbox, summary);
		appendOutbox(outboxMailboxes, mailbox, summary);
	}

	return {
		inbound,
		backups,
		imports: {
			running: importMailboxes.reduce((total, entry) => total + entry.running, 0),
			failed: importMailboxes.reduce((total, entry) => total + entry.failed, 0),
			mailboxes: importMailboxes,
			truncated: directory.truncated,
		},
		webhooks,
		outbox: {
			queued: outboxMailboxes.reduce((total, entry) => total + entry.queued, 0),
			failed: outboxMailboxes.reduce((total, entry) => total + entry.failed, 0),
			mailboxes: outboxMailboxes,
			truncated: directory.truncated,
		},
	};
}

function appendImports(target: MailboxImportJobs[], mailbox: { id: string; address: string }, summary: MailboxJobSummary): void {
	if (!summary.imports.running && !summary.imports.failed) return;
	target.push({
		mailboxId: mailbox.id,
		address: mailbox.address,
		running: summary.imports.running,
		failed: summary.imports.failed,
		rows: summary.imports.rows,
	});
}

function appendOutbox(target: MailboxOutboxJobs[], mailbox: { id: string; address: string }, summary: MailboxJobSummary): void {
	if (!summary.outbox.queued && !summary.outbox.failed) return;
	target.push({
		mailboxId: mailbox.id,
		address: mailbox.address,
		queued: summary.outbox.queued,
		failed: summary.outbox.failed,
		rows: summary.outbox.rows,
	});
}
