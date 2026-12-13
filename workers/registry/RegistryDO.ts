import { DurableObject } from "cloudflare:workers";
import { and, asc, desc, eq, gte, inArray, isNull, lt, lte, or, sql, type SQL } from "drizzle-orm";
import { drizzle, type DrizzleSqliteDODatabase } from "drizzle-orm/durable-sqlite";
import type {
	AdminJobs,
	Alias,
	ApiToken,
	AuditAction,
	AuditEntry,
	BackupData,
	BackupWebhook,
	DirectoryUser,
	Domain,
	Mailbox,
	MailboxAccess,
	MailboxBackup,
	MailboxBackupSettings,
	MailboxBackupTrigger,
	MailboxRole,
	Member,
	PushPreferences,
	RestoreResult,
	Scope,
} from "../../shared/api";
import {
	BACKUP_FORMAT,
	DEFAULT_MAILBOX_BACKUP_SETTINGS,
	DEFAULT_PUSH_PREFERENCES,
	MAILBOX_BACKUP_KEEP_MAX,
	MAILBOX_BACKUP_KEEP_MIN,
	mergePushPreferences,
	parsePushPreferences,
} from "../../shared/api";
import {
	type WebhookDelivery,
	type WebhookDeliverySummary,
	type WebhookEndpoint,
	type WebhookEvent,
	type WebhookEventType,
	WEBHOOK_EVENT_TYPES,
} from "../../shared/webhooks";
import { domainOf, normalizeAddress, normalizeDomain } from "../../shared/address";
import { checkOutboundUrl } from "../../shared/outbound-url";
import { adminEmails } from "../auth/access";
import { openSecret, sealSecret } from "../lib/crypto";
import { runMigrations } from "../lib/migrate";
import { ok, type Result } from "../lib/result";
import { generateVapidKeys, type PushSubscriptionKeys, type VapidKeys } from "../push/webpush";
import {
	nextAttemptAtFor,
	nextFailureState,
	resetFailureState,
	WEBHOOK_CLAIM_MS,
	WEBHOOK_MAX_ATTEMPTS,
	WEBHOOK_TIMEOUT_MS,
	webhookHeaders,
} from "../webhooks/delivery";
import { webhookTransport } from "../webhooks/transport";
import { MAILBOX_BACKUP_INTERVAL_MS, mailboxBackupKeys } from "../backup/keys";
import {
	aliases,
	apiTokens,
	admins,
	auditLog,
	deletedMailboxes,
	domains,
	eventStreams,
	inboundRepairs,
	mailboxBackups,
	mailboxes,
	mailboxMembers,
	providerMessages,
	pushSubscriptions,
	REGISTRY_MIGRATIONS,
	serverKeys,
	updateCache,
	userExtensions,
	userFlags,
	webhookDeliveries,
	webhookEndpoints,
} from "./schema";
import { splitSubaddress } from "../email/subaddress";
import type { InboundRepairJob } from "../email/repair";

/** How many audit entries are kept; older rows are pruned on write. */
const AUDIT_LOG_LIMIT = 5000;
/** One refusal row per actor and route class per this window. */
const AUDIT_REFUSAL_WINDOW_MS = 60_000;

type AuditCategory = "refusal" | "activity" | "directory";

/** Actions a member makes in their own mailboxes; the rest change the directory. */
const ACTIVITY_AUDIT_ACTIONS = new Set<AuditAction>([
	"label.created",
	"label.updated",
	"label.deleted",
	"thread.assigned",
	"filter.created",
	"filter.updated",
	"filter.reordered",
	"filter.deleted",
	"import.created",
	"import.started",
	"import.cancelled",
	"mail.exported",
	"mail.downloaded",
	"webhook.tested",
	"webhook.delivery_retried",
	"inbound.replayed",
	"inbound.discarded",
]);

function auditCategory(action: AuditAction): AuditCategory {
	if (action === "admin.denied" || action === "admin.failed") return "refusal";
	return ACTIVITY_AUDIT_ACTIONS.has(action) ? "activity" : "directory";
}
/** A pending webhook backlog beyond this is marked failed, never silently dropped. */
const WEBHOOK_PENDING_LIMIT = 1000;
/** Provider Message-ID mappings are kept long enough for delivery events to arrive. */
const PROVIDER_MESSAGE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Filters for the admin page and the exported audit file. */
export interface AuditQuery {
	limit?: number;
	action?: AuditAction;
	actor?: string;
	target?: string;
	/** Matches actor, target, detail or action. */
	q?: string;
	since?: number;
	until?: number;
	/** Only entries older than this (ms since epoch), for paging. */
	before?: number;
}

/**
 * The single, global directory: which domains this install serves, which
 * mailboxes exist, and who may open each one. Always addressed by the name
 * "global" (see `getRegistry`).
 *
 * Expects already-validated input; validation lives in the API layer.
 */
export class RegistryDO extends DurableObject<Env> {
	private db: DrizzleSqliteDODatabase;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.db = drizzle(ctx.storage);
		ctx.blockConcurrencyWhile(async () => runMigrations(ctx.storage, REGISTRY_MIGRATIONS));
	}

	// ---- Audit log -------------------------------------------------------

	/**
	 * Bounds a detail object before it is stored. Truncating the serialized
	 * JSON would leave invalid JSON (and one such row breaks the whole log),
	 * so clip the values first and only fall back to a wrapped preview, which
	 * is always valid.
	 */
	private serializeAuditDetail(detail: Record<string, unknown>): string {
		const seen = new WeakSet<object>();
		const clip = (value: unknown, depth: number): unknown => {
			if (value === null) return null;
			if (typeof value === "string") return value.length > 512 ? `${value.slice(0, 512)}…` : value;
			if (typeof value === "number" || typeof value === "boolean") return value;
			if (typeof value === "bigint") return value.toString();
			if (typeof value !== "object") return null;
			if (depth >= 3) return "[…]";
			if (seen.has(value)) return "[circular]";
			seen.add(value);
			if (Array.isArray(value)) return value.slice(0, 20).map((entry) => clip(entry, depth + 1));
			return Object.fromEntries(
				Object.entries(value as Record<string, unknown>)
					.slice(0, 50)
					.map(([key, entry]) => [key, clip(entry, depth + 1)]),
			);
		};
		const text = JSON.stringify(clip(detail, 0)) ?? "null";
		// Only a pathological shape can get here; the wrapper keeps it parseable.
		return text.length > 4000 ? JSON.stringify({ truncated: true, preview: text.slice(0, 3900) }) : text;
	}

	/** A stored detail that cannot be parsed must not hide the rest of the log. */
	private parseAuditDetail(raw: string | null): Record<string, unknown> | null {
		if (!raw) return null;
		try {
			const parsed: unknown = JSON.parse(raw);
			return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : { value: parsed };
		} catch {
			return { unparsed: raw.slice(0, 4000) };
		}
	}

	/** Writes one administrative change and prunes the oldest past the cap. */
	async recordAudit(input: {
		action: AuditAction;
		actor: string;
		actorKind: "user" | "token" | "machine";
		actorToken?: string | null;
		target: string;
		detail?: Record<string, unknown> | null;
	}): Promise<void> {
		const now = Date.now();
		const actor = normalizeAddress(input.actor);
		const target = input.target.slice(0, 320);
		const category = auditCategory(input.action);
		// A refused request is caller-triggered. Keep one row per actor and route
		// class per window so a signed-in stranger cannot flood the history.
		if (category === "refusal") {
			const recent = this.db
				.select({ id: auditLog.id })
				.from(auditLog)
				.where(
					and(
						eq(auditLog.category, "refusal"),
						eq(auditLog.actor, actor),
						eq(auditLog.target, target),
						gte(auditLog.createdAt, now - AUDIT_REFUSAL_WINDOW_MS),
					),
				)
				.limit(1)
				.all();
			if (recent.length) return;
		}
		this.db
			.insert(auditLog)
			.values({
				id: crypto.randomUUID(),
				action: input.action,
				actor,
				actorKind: input.actorKind,
				actorToken: input.actorToken ?? null,
				target,
				detail: input.detail && Object.keys(input.detail).length ? this.serializeAuditDetail(input.detail) : null,
				category,
				createdAt: now,
			})
			.run();
		const count = this.ctx.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log").one().n;
		if (count > AUDIT_LOG_LIMIT + 500) {
			// Refusals go first, member activity second, directory changes last, so
			// neither kind of caller-triggered row can displace a directory entry.
			let excess = count - AUDIT_LOG_LIMIT;
			for (const category of ["refusal", "activity", "directory"] as const) {
				if (excess <= 0) break;
				const deleted = this.ctx.storage.sql.exec(
					"DELETE FROM audit_log WHERE id IN (SELECT id FROM audit_log WHERE category = ? ORDER BY created_at ASC, id ASC LIMIT ?)",
					category,
					excess,
				).rowsWritten;
				excess -= deleted;
			}
		}
	}

	async listAudit(input: number | AuditQuery = 100): Promise<AuditEntry[]> {
		const query: AuditQuery = typeof input === "number" ? { limit: input } : input;
		const conditions: SQL[] = [];
		if (query.action) conditions.push(eq(auditLog.action, query.action));
		if (query.since !== undefined) conditions.push(gte(auditLog.createdAt, query.since));
		if (query.until !== undefined) conditions.push(lt(auditLog.createdAt, query.until));
		if (query.before !== undefined) conditions.push(lt(auditLog.createdAt, query.before));
		const contains = (needle: string | undefined) => {
			const term = needle?.trim().toLowerCase();
			return term ? sql`instr(lower(${auditLog.actor} || ' ' || ${auditLog.target} || ' ' || coalesce(${auditLog.detail}, '') || ' ' || ${auditLog.action}), ${term}) > 0` : null;
		};
		const actor = contains(query.actor);
		if (actor) conditions.push(actor);
		const target = contains(query.target);
		if (target) conditions.push(target);
		const q = contains(query.q);
		if (q) conditions.push(q);

		const rows = this.db
			.select()
			.from(auditLog)
			.where(conditions.length ? and(...conditions) : undefined)
			.orderBy(desc(auditLog.createdAt), desc(auditLog.id))
			.limit(Math.min(Math.max(query.limit ?? 100, 1), AUDIT_LOG_LIMIT))
			.all();
		const entries: AuditEntry[] = rows.map((row) => ({
			id: row.id,
			action: row.action as AuditAction,
			actor: row.actor,
			actorKind: row.actorKind as AuditEntry["actorKind"],
			actorToken: row.actorToken,
			target: row.target,
			detail: this.parseAuditDetail(row.detail),
			createdAt: row.createdAt,
		}));
		return entries;
	}

	// ---- Event stream leases ---------------------------------------------

	/**
	 * Takes one of a person's few concurrent-stream slots. Expired leases are
	 * swept first, so a stream that ended without releasing cannot block forever.
	 */
	async acquireEventStream(rawEmail: string, id: string, ttlMs: number, limit: number): Promise<boolean> {
		const email = normalizeAddress(rawEmail);
		const now = Date.now();
		this.db.delete(eventStreams).where(lt(eventStreams.expiresAt, now)).run();
		const open = this.db.select({ n: sql<number>`count(*)` }).from(eventStreams).where(eq(eventStreams.userEmail, email)).get()?.n ?? 0;
		if (open >= limit) return false;
		this.db.insert(eventStreams).values({ id, userEmail: email, createdAt: now, expiresAt: now + ttlMs }).run();
		return true;
	}

	async releaseEventStream(id: string): Promise<void> {
		this.db.delete(eventStreams).where(eq(eventStreams.id, id)).run();
	}

	// ---- Mailbox snapshots -----------------------------------------------

	/** The deployment-wide schedule and retention, from Advanced → Backups. */
	async getBackupSettings(): Promise<MailboxBackupSettings> {
		const stored = await this.ctx.storage.get<Partial<MailboxBackupSettings>>("backup:settings");
		return normalizeBackupSettings(stored ?? null);
	}

	async setBackupSettings(input: Partial<MailboxBackupSettings>): Promise<MailboxBackupSettings> {
		const settings = normalizeBackupSettings(input);
		await this.ctx.storage.put("backup:settings", settings);
		return settings;
	}

	/** Snapshots for one mailbox, newest first. */
	async listMailboxBackups(mailboxId: string): Promise<MailboxBackup[]> {
		return this.db
			.select()
			.from(mailboxBackups)
			.where(eq(mailboxBackups.mailboxId, mailboxId))
			.orderBy(desc(mailboxBackups.createdAt), desc(mailboxBackups.id))
			.all()
			.map(toMailboxBackup);
	}

	async getMailboxBackup(id: string): Promise<MailboxBackup | null> {
		const row = this.db.select().from(mailboxBackups).where(eq(mailboxBackups.id, id)).get();
		return row ? toMailboxBackup(row) : null;
	}

	/** Counts for the operations view, plus a bounded list of the newest failures. */
	async backupJobView(limit = 10): Promise<AdminJobs["backups"]> {
		const counts = { queued: 0, running: 0, failed: 0 };
		const rows = this.db
			.select({ status: mailboxBackups.status, n: sql<number>`count(*)` })
			.from(mailboxBackups)
			.where(inArray(mailboxBackups.status, ["queued", "running", "failed"]))
			.groupBy(mailboxBackups.status)
			.all();
		for (const row of rows) {
			if (row.status === "queued" || row.status === "running" || row.status === "failed") counts[row.status] = Number(row.n);
		}
		const failed = this.db
			.select()
			.from(mailboxBackups)
			.where(eq(mailboxBackups.status, "failed"))
			.orderBy(desc(mailboxBackups.createdAt), desc(mailboxBackups.id))
			.limit(Math.min(Math.max(Math.trunc(limit), 1), 50))
			.all()
			.map(toMailboxBackup);
		return { counts, failed };
	}

	/** A run interrupted by a crash would otherwise block this mailbox forever. */
	private expireStaleBackups(now = Date.now()): void {
		this.db
			.update(mailboxBackups)
			.set({ status: "failed", completedAt: now, error: "The snapshot stopped before it finished" })
			.where(
				and(
					eq(mailboxBackups.status, "running"),
					sql`coalesce(${mailboxBackups.startedAt}, ${mailboxBackups.createdAt}) < ${now - 60 * 60_000}`,
				),
			)
			.run();
	}

	/**
	 * Queues one snapshot. A mailbox never has two queued or running backups:
	 * asking again returns the one already waiting, so a double click is harmless.
	 */
	async enqueueMailboxBackup(input: {
		mailboxId: string;
		trigger: MailboxBackupTrigger;
		createdBy: string;
	}): Promise<MailboxBackup> {
		this.expireStaleBackups();
		const active = this.db
			.select()
			.from(mailboxBackups)
			.where(and(eq(mailboxBackups.mailboxId, input.mailboxId), inArray(mailboxBackups.status, ["queued", "running"])))
			.orderBy(desc(mailboxBackups.createdAt))
			.get();
		if (active) return toMailboxBackup(active);
		const row = this.db
			.insert(mailboxBackups)
			.values({
				id: crypto.randomUUID(),
				mailboxId: input.mailboxId,
				createdAt: Date.now(),
				status: "queued",
				trigger: input.trigger,
				createdBy: input.createdBy,
			})
			.returning()
			.get();
		await this.scheduleAlarm();
		return toMailboxBackup(row);
	}

	/**
	 * The cron path: at the configured UTC hour, queue one snapshot per mailbox
	 * whose newest successful one is a day old. Returns how many were queued.
	 */
	async enqueueScheduledBackups(): Promise<number> {
		const now = Date.now();
		this.pruneProviderMessages(now - PROVIDER_MESSAGE_TTL_MS);
		const settings = await this.getBackupSettings();
		if (!settings.enabled) return 0;
		// The cron wakes every hour; only the selected hour takes snapshots.
		if (new Date(now).getUTCHours() !== settings.hourUtc) return 0;
		this.expireStaleBackups(now);
		let queued = 0;
		for (const mailbox of this.db.select({ id: mailboxes.id }).from(mailboxes).all()) {
			const active = this.db
				.select({ id: mailboxBackups.id })
				.from(mailboxBackups)
				.where(and(eq(mailboxBackups.mailboxId, mailbox.id), inArray(mailboxBackups.status, ["queued", "running"])))
				.get();
			if (active) continue;
			const latest = this.db
				.select({ createdAt: mailboxBackups.createdAt })
				.from(mailboxBackups)
				.where(and(eq(mailboxBackups.mailboxId, mailbox.id), eq(mailboxBackups.status, "done")))
				.orderBy(desc(mailboxBackups.createdAt))
				.get();
			if (latest && now - latest.createdAt < MAILBOX_BACKUP_INTERVAL_MS) continue;
			this.db
				.insert(mailboxBackups)
				.values({
					id: crypto.randomUUID(),
					mailboxId: mailbox.id,
					createdAt: now,
					status: "queued",
					trigger: "scheduled",
					createdBy: "schedule",
				})
				.run();
			queued++;
		}
		if (queued) await this.scheduleAlarm();
		return queued;
	}

	/** Deletes a snapshot's row and its two R2 objects. */
	async deleteMailboxBackup(id: string): Promise<MailboxBackup | null> {
		const row = this.db.delete(mailboxBackups).where(eq(mailboxBackups.id, id)).returning().get();
		if (!row) return null;
		const keys = mailboxBackupKeys(row.mailboxId, row.id);
		await this.env.BUCKET.delete([keys.manifest, keys.mbox]).catch((err) => console.warn("Backup object delete failed", String(err)));
		return toMailboxBackup(row);
	}

	/** Runs one queued snapshot, then prunes older ones. Called by the alarm. */
	async runBackupQueue(): Promise<void> {
		this.expireStaleBackups();
		const job = this.db
			.select()
			.from(mailboxBackups)
			.where(eq(mailboxBackups.status, "queued"))
			.orderBy(asc(mailboxBackups.createdAt), asc(mailboxBackups.id))
			.get();
		if (!job) return;

		const startedAt = Date.now();
		this.db.update(mailboxBackups).set({ status: "running", startedAt }).where(eq(mailboxBackups.id, job.id)).run();
		const mailbox = this.mailboxRow(job.mailboxId);
		if (!mailbox) {
			this.db
				.update(mailboxBackups)
				.set({ status: "failed", completedAt: Date.now(), error: "The mailbox no longer exists" })
				.where(eq(mailboxBackups.id, job.id))
				.run();
			return;
		}

		const keys = mailboxBackupKeys(job.mailboxId, job.id);
		try {
			const result = await this.env.MAILBOX.get(this.env.MAILBOX.idFromName(job.mailboxId)).createBackup({
				backupId: job.id,
				createdAt: job.createdAt,
				manifestKey: keys.manifest,
				mboxKey: keys.mbox,
			});
			this.db
				.update(mailboxBackups)
				.set({
					status: "done",
					completedAt: Date.now(),
					messageCount: result.messageCount,
					sizeBytes: result.sizeBytes,
					error: null,
				})
				.where(eq(mailboxBackups.id, job.id))
				.run();
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			console.warn("Mailbox backup failed", job.mailboxId, message);
			this.db
				.update(mailboxBackups)
				.set({ status: "failed", completedAt: Date.now(), error: message.slice(0, 500) })
				.where(eq(mailboxBackups.id, job.id))
				.run();
			await this.env.BUCKET.delete([keys.manifest, keys.mbox]).catch(() => {});
		}
		await this.pruneMailboxBackups(job.mailboxId);
	}

	/** Keeps the newest successful snapshots; older finished ones are removed with their objects. */
	private async pruneMailboxBackups(mailboxId: string): Promise<void> {
		const settings = await this.getBackupSettings();
		const rows = this.db
			.select()
			.from(mailboxBackups)
			.where(eq(mailboxBackups.mailboxId, mailboxId))
			.orderBy(desc(mailboxBackups.createdAt), desc(mailboxBackups.id))
			.all();
		const keep = new Set<string>();
		for (const row of rows) if (row.status === "queued" || row.status === "running") keep.add(row.id);
		let done = 0;
		let failed = 0;
		for (const row of rows) {
			if (row.status === "done" && done++ < settings.keep) keep.add(row.id);
			// Keep a few recent failures so an operator can see why, without letting them crowd out good snapshots.
			else if (row.status === "failed" && failed++ < 5) keep.add(row.id);
		}
		for (const row of rows) {
			if (!keep.has(row.id)) await this.deleteMailboxBackup(row.id);
		}
	}

	// ---- Backup and restore ----------------------------------------------

	/** The directory's configuration, without mail, tokens or personal settings. */
	async exportBackup(): Promise<BackupData> {
		return {
			format: BACKUP_FORMAT,
			version: 1,
			exportedAt: Date.now(),
			domains: await this.listDomains(),
			mailboxes: this.db
				.select({
					id: mailboxes.id,
					address: mailboxes.address,
					domain: mailboxes.domain,
					displayName: mailboxes.displayName,
					createdAt: mailboxes.createdAt,
				})
				.from(mailboxes)
				.orderBy(asc(mailboxes.domain), asc(mailboxes.address))
				.all(),
			aliases: this.db
				.select({
					address: aliases.address,
					mailboxId: aliases.mailboxId,
					displayName: aliases.displayName,
					createdAt: aliases.createdAt,
				})
				.from(aliases)
				.orderBy(asc(aliases.address))
				.all()
				.map((row) => ({ ...row, displayName: row.displayName ?? "" })),
			members: this.db.select().from(mailboxMembers).orderBy(asc(mailboxMembers.mailboxId), asc(mailboxMembers.userEmail)).all(),
			webhooks: this.db
				.select()
				.from(webhookEndpoints)
				.orderBy(asc(webhookEndpoints.createdAt))
				.all()
				.map((row) => ({
					id: row.id,
					name: row.name,
					url: row.url,
					events: JSON.parse(row.events) as string[],
					mailboxIds: JSON.parse(row.mailboxIds) as string[],
					secretSealed: row.secretSealed,
					enabled: row.enabled,
					createdAt: row.createdAt,
					createdBy: row.createdBy,
				})),
		};
	}

	/**
	 * Merges a backup into the directory. Nothing is overwritten: an entry that
	 * already exists (by ID or address) is skipped, so restoring the same file
	 * twice is harmless and a restore cannot silently take over a live mailbox.
	 * With `dryRun`, only the counts are returned.
	 */
	async restoreBackup(backup: BackupData, dryRun: boolean): Promise<Result<RestoreResult>> {
		const existingDomains = new Set(this.db.select({ domain: domains.domain }).from(domains).all().map((row) => row.domain));
		const domainNames = new Set([...existingDomains, ...backup.domains.map((d) => d.domain)]);
		const existingMailboxes = this.db.select({ id: mailboxes.id, address: mailboxes.address }).from(mailboxes).all();
		const existingMailboxIds = new Set(existingMailboxes.map((m) => m.id));
		const backupMailboxIds = new Set(backup.mailboxes.map((m) => m.id));
		const allMailboxIds = new Set([...existingMailboxIds, ...backupMailboxIds]);
		const existingAddresses = new Set(existingMailboxes.map((m) => m.address));
		const aliasAddresses = new Set(this.db.select({ address: aliases.address }).from(aliases).all().map((row) => row.address));

		for (const mailbox of backup.mailboxes) {
			if (!domainNames.has(mailbox.domain)) {
				return { ok: false, code: "invalid", message: `Mailbox ${mailbox.address} is on ${mailbox.domain}, which isn't in the backup or this directory` };
			}
		}
		if (new Set(backup.domains.map((d) => d.domain)).size !== backup.domains.length) {
			return { ok: false, code: "invalid", message: "The backup names the same domain twice" };
		}
		if (backupMailboxIds.size !== backup.mailboxes.length) {
			return { ok: false, code: "invalid", message: "The backup names the same mailbox ID twice" };
		}
		if (new Set(backup.mailboxes.map((m) => m.address)).size !== backup.mailboxes.length) {
			return { ok: false, code: "invalid", message: "The backup names the same mailbox address twice" };
		}
		for (const domain of backup.domains) {
			if (domain.catchAllMailboxId && !allMailboxIds.has(domain.catchAllMailboxId)) {
				return { ok: false, code: "invalid", message: `The catch-all for ${domain.domain} points at a mailbox that isn't in the backup or this directory` };
			}
		}
		for (const alias of backup.aliases) {
			if (!allMailboxIds.has(alias.mailboxId)) {
				return { ok: false, code: "invalid", message: `Alias ${alias.address} points at a mailbox that isn't in the backup or this directory` };
			}
		}
		if (new Set(backup.aliases.map((a) => a.address)).size !== backup.aliases.length) {
			return { ok: false, code: "invalid", message: "The backup names the same alias twice" };
		}
		for (const member of backup.members) {
			if (!allMailboxIds.has(member.mailboxId)) {
				return { ok: false, code: "invalid", message: `Member ${member.userEmail} points at a mailbox that isn't in the backup or this directory` };
			}
		}

		/** Mailboxes that exist now or will be added by this restore. */
		const availableMailboxIds = new Set(existingMailboxIds);
		const skipped = { domains: 0, mailboxes: 0, aliases: 0, members: 0, webhooks: 0 };

		const domainsToAdd = backup.domains.filter((domain) => {
			if (existingDomains.has(domain.domain)) {
				skipped.domains++;
				return false;
			}
			return true;
		});
		const mailboxesToAdd = backup.mailboxes.filter((mailbox) => {
			if (existingMailboxIds.has(mailbox.id) || existingAddresses.has(mailbox.address)) {
				skipped.mailboxes++;
				return false;
			}
			availableMailboxIds.add(mailbox.id);
			existingAddresses.add(mailbox.address);
			return true;
		});
		const aliasesToAdd = backup.aliases.filter((alias) => {
			if (!availableMailboxIds.has(alias.mailboxId) || existingAddresses.has(alias.address) || aliasAddresses.has(alias.address)) {
				skipped.aliases++;
				return false;
			}
			aliasAddresses.add(alias.address);
			return true;
		});
		const membersToAdd = backup.members.filter((member) => {
			if (!availableMailboxIds.has(member.mailboxId)) {
				skipped.members++;
				return false;
			}
			const exists = this.db
				.select({ userEmail: mailboxMembers.userEmail })
				.from(mailboxMembers)
				.where(and(eq(mailboxMembers.mailboxId, member.mailboxId), eq(mailboxMembers.userEmail, member.userEmail)))
				.get();
			if (exists) {
				skipped.members++;
				return false;
			}
			return true;
		});

		// Sealed secrets can only be checked outside the synchronous transaction.
		const existingWebhookIds = new Set(this.db.select({ id: webhookEndpoints.id }).from(webhookEndpoints).all().map((row) => row.id));
		const webhooksToAdd: BackupWebhook[] = [];
		for (const endpoint of backup.webhooks) {
			if (existingWebhookIds.has(endpoint.id) || endpoint.mailboxIds.some((id) => !availableMailboxIds.has(id))) {
				skipped.webhooks++;
				continue;
			}
			const events = endpoint.events.filter((event): event is WebhookEventType =>
				(WEBHOOK_EVENT_TYPES as readonly string[]).includes(event),
			);
			if (!events.length) {
				skipped.webhooks++;
				continue;
			}
			try {
				const secret = await openSecret(this.env, endpoint.secretSealed, `webhook:${endpoint.id}`);
				if (!secret) throw new Error("secret can't be opened");
				webhooksToAdd.push({ ...endpoint, events });
			} catch {
				console.warn("Backup webhook secret can't be opened; skipping", endpoint.id);
				skipped.webhooks++;
			}
		}

		const summary = {
			domains: domainsToAdd.length,
			mailboxes: mailboxesToAdd.length,
			aliases: aliasesToAdd.length,
			members: membersToAdd.length,
			webhooks: webhooksToAdd.length,
			skipped: Object.values(skipped).reduce((total, count) => total + count, 0),
		};
		if (dryRun) return ok({ dryRun, summary });

		this.ctx.storage.transactionSync(() => {
			for (const domain of domainsToAdd) {
				this.db
					.insert(domains)
					.values({ domain: domain.domain, createdAt: domain.createdAt, catchAllMailboxId: domain.catchAllMailboxId })
					.onConflictDoNothing()
					.run();
			}
			for (const mailbox of mailboxesToAdd) {
				this.db.insert(mailboxes).values(mailbox).onConflictDoNothing().run();
				// A restored ID must not be erased by a purge tombstone left from its deletion.
				this.db.delete(deletedMailboxes).where(eq(deletedMailboxes.id, mailbox.id)).run();
			}
			for (const alias of aliasesToAdd) {
				this.db
					.insert(aliases)
					.values({ address: alias.address, mailboxId: alias.mailboxId, displayName: alias.displayName || null, createdAt: alias.createdAt })
					.onConflictDoNothing()
					.run();
			}
			for (const member of membersToAdd) this.db.insert(mailboxMembers).values(member).onConflictDoNothing().run();
			for (const endpoint of webhooksToAdd) {
				this.db
					.insert(webhookEndpoints)
					.values({
						id: endpoint.id,
						name: endpoint.name,
						url: endpoint.url,
						events: JSON.stringify(endpoint.events),
						mailboxIds: JSON.stringify(endpoint.mailboxIds),
						secretSealed: endpoint.secretSealed,
						enabled: endpoint.enabled,
						createdAt: endpoint.createdAt,
						createdBy: endpoint.createdBy,
					})
					.onConflictDoNothing()
					.run();
			}
		});
		return ok({ dryRun, summary });
	}

	// ---- Domains ---------------------------------------------------------

	async listDomains(): Promise<Domain[]> {
		return this.db.select().from(domains).orderBy(asc(domains.domain)).all();
	}

	async addDomain(rawDomain: string): Promise<Result<Domain>> {
		const domain = normalizeDomain(rawDomain);
		const row = this.db.insert(domains).values({ domain, createdAt: Date.now() }).onConflictDoNothing().returning().get();
		return row ? ok(row) : { ok: false, code: "conflict", message: `Domain ${domain} already exists` };
	}

	async removeDomain(rawDomain: string): Promise<Result<null>> {
		const domain = normalizeDomain(rawDomain);
		const inUse = this.db.select({ id: mailboxes.id }).from(mailboxes).where(eq(mailboxes.domain, domain)).limit(1).get();
		if (inUse) return { ok: false, code: "conflict", message: `Domain ${domain} still has mailboxes` };
		const aliasInUse = this.db
			.select({ address: aliases.address })
			.from(aliases)
			.all()
			.some((row) => domainOf(row.address) === domain);
		if (aliasInUse) return { ok: false, code: "conflict", message: `Domain ${domain} still has aliases` };
		const deleted = this.db.delete(domains).where(eq(domains.domain, domain)).returning().get();
		return deleted ? ok(null) : { ok: false, code: "not_found", message: `Domain ${domain} not found` };
	}

	// ---- Mailboxes -------------------------------------------------------

	/** A mailbox row without its aliases, for internal checks. */
	private mailboxRow(id: string): typeof mailboxes.$inferSelect | undefined {
		return this.db.select().from(mailboxes).where(eq(mailboxes.id, id)).get();
	}

	private aliasAddresses(mailboxId: string): string[] {
		return this.db
			.select({ address: aliases.address })
			.from(aliases)
			.where(eq(aliases.mailboxId, mailboxId))
			.orderBy(asc(aliases.address))
			.all()
			.map((row) => row.address);
	}

	private aliasNames(mailboxId: string): Record<string, string> {
		const names: Record<string, string> = {};
		for (const row of this.db
			.select({ address: aliases.address, displayName: aliases.displayName })
			.from(aliases)
			.where(eq(aliases.mailboxId, mailboxId))
			.all()) {
			if (row.displayName) names[row.address] = row.displayName;
		}
		return names;
	}

	/** Every mailbox's aliases and their names, in one query, keyed by mailbox ID. */
	private aliasMap(): Map<string, { aliases: string[]; names: Record<string, string> }> {
		const map = new Map<string, { aliases: string[]; names: Record<string, string> }>();
		for (const row of this.db.select().from(aliases).orderBy(asc(aliases.address)).all()) {
			const entry = map.get(row.mailboxId) ?? { aliases: [], names: {} };
			entry.aliases.push(row.address);
			if (row.displayName) entry.names[row.address] = row.displayName;
			map.set(row.mailboxId, entry);
		}
		return map;
	}

	async listMailboxes(): Promise<Mailbox[]> {
		const aliasesByMailbox = this.aliasMap();
		return this.db
			.select()
			.from(mailboxes)
			.orderBy(asc(mailboxes.domain), asc(mailboxes.address))
			.all()
			.map((row) => toMailbox(row, aliasesByMailbox.get(row.id)?.aliases ?? [], aliasesByMailbox.get(row.id)?.names ?? {}));
	}

	/**
	 * A bounded page of mailbox IDs and addresses for background-job checks.
	 * One extra row proves there are more without loading the rest.
	 */
	async listMailboxAddresses(limit: number): Promise<{ mailboxes: { id: string; address: string }[]; truncated: boolean }> {
		const capped = Math.min(Math.max(Math.trunc(limit), 1), 500);
		const rows = this.db
			.select({ id: mailboxes.id, address: mailboxes.address })
			.from(mailboxes)
			.orderBy(asc(mailboxes.address), asc(mailboxes.id))
			.limit(capped + 1)
			.all();
		return { mailboxes: rows.slice(0, capped), truncated: rows.length > capped };
	}

	async getMailbox(id: string): Promise<Mailbox | null> {
		const row = this.mailboxRow(id);
		return row ? toMailbox(row, this.aliasAddresses(row.id), this.aliasNames(row.id)) : null;
	}

	/** Changes the display name only; the address and the Durable Object ID stay. */
	async setMailboxDisplayName(id: string, rawName: string): Promise<Result<Mailbox>> {
		const name = rawName.trim().slice(0, 100);
		if (!name) return { ok: false, code: "invalid", message: "Give the mailbox a display name" };
		const row = this.db.update(mailboxes).set({ displayName: name }).where(eq(mailboxes.id, id)).returning().get();
		return row ? ok(toMailbox(row, this.aliasAddresses(row.id), this.aliasNames(row.id))) : { ok: false, code: "not_found", message: "Mailbox not found" };
	}

	// ---- Directory admins and users ---------------------------------------

	async isAdmin(rawEmail: string): Promise<boolean> {
		return !!this.db.select({ email: admins.email }).from(admins).where(eq(admins.email, normalizeAddress(rawEmail))).get();
	}

	async listAdmins(): Promise<{ email: string; createdAt: number; createdBy: string }[]> {
		return this.db.select().from(admins).orderBy(asc(admins.email)).all();
	}

	async grantAdmin(rawEmail: string, createdBy: string): Promise<{ email: string; createdAt: number; createdBy: string }> {
		const email = normalizeAddress(rawEmail);
		const now = Date.now();
		const row = this.db
			.insert(admins)
			.values({ email, createdAt: now, createdBy: normalizeAddress(createdBy) })
			.onConflictDoUpdate({ target: admins.email, set: { createdBy: normalizeAddress(createdBy) } })
			.returning()
			.get();
		return row!;
	}

	/** Refuses to remove the last admin when ADMIN_EMAILS is empty. */
	async revokeAdmin(rawEmail: string): Promise<Result<null>> {
		const email = normalizeAddress(rawEmail);
		const bootstrap = adminEmails(this.env);
		if (bootstrap.has(email)) {
			return { ok: false, code: "conflict", message: "This address is an ADMIN_EMAILS entry. Change the deployment secret instead." };
		}
		const total = this.db.select({ n: sql<number>`count(*)` }).from(admins).get()?.n ?? 0;
		if (total <= 1 && bootstrap.size === 0) {
			return { ok: false, code: "conflict", message: "Keep at least one administrator, or set ADMIN_EMAILS first." };
		}
		const row = this.db.delete(admins).where(eq(admins.email, email)).returning().get();
		return row ? ok(null) : { ok: false, code: "not_found", message: "Administrator not found" };
	}

	/** Everyone with a mailbox role, an admin entry, an API token or a user setting. */
	async directoryUsers(): Promise<DirectoryUser[]> {
		const bootstrap = adminEmails(this.env);
		const adminRows = new Set(this.db.select({ email: admins.email }).from(admins).all().map((row) => row.email));
		const members = this.db
			.select({
				email: mailboxMembers.userEmail,
				role: mailboxMembers.role,
				id: mailboxes.id,
				address: mailboxes.address,
				displayName: mailboxes.displayName,
			})
			.from(mailboxMembers)
			.innerJoin(mailboxes, eq(mailboxes.id, mailboxMembers.mailboxId))
			.all();
		const tokenRows = this.db
			.select({ email: apiTokens.userEmail, lastUsedAt: apiTokens.lastUsedAt, revokedAt: apiTokens.revokedAt })
			.from(apiTokens)
			.all();
		const extensionUsers = this.db.select({ email: userExtensions.userEmail }).from(userExtensions).all();
		const pushUsers = this.db.select({ email: pushSubscriptions.userEmail }).from(pushSubscriptions).all();
		const emails = new Set<string>([
			...bootstrap,
			...adminRows,
			...members.map((row) => row.email),
			...tokenRows.map((row) => row.email),
			...extensionUsers.map((row) => row.email),
			...pushUsers.map((row) => row.email),
		]);
		return [...emails]
			.map((email): DirectoryUser => {
				const roles = members.filter((row) => row.email === email);
				const tokens = tokenRows.filter((row) => row.email === email && row.revokedAt === null);
				const lastUsed = tokens.reduce<number | null>((max, row) => (row.lastUsedAt && (!max || row.lastUsedAt > max) ? row.lastUsedAt : max), null);
				return {
					email,
					isAdmin: bootstrap.has(email) || adminRows.has(email),
					bootstrapAdmin: bootstrap.has(email),
					mailboxes: roles.map((row) => ({ id: row.id, address: row.address, displayName: row.displayName, role: row.role })),
					tokenCount: tokens.length,
					lastTokenUsedAt: lastUsed,
				};
			})
			.sort((a, b) => a.email.localeCompare(b.email));
	}

	/** Which mailbox owns this exact address, if any. Aliases are not mailboxes; see `resolveRecipient`. */
	async resolveAddress(rawAddress: string): Promise<Mailbox | null> {
		const row = this.db.select().from(mailboxes).where(eq(mailboxes.address, normalizeAddress(rawAddress))).get();
		return row ? toMailbox(row, this.aliasAddresses(row.id), this.aliasNames(row.id)) : null;
	}

	/**
	 * Where mail addressed to `rawAddress` goes: an exact mailbox, then an alias,
	 * then the domain's catch-all. `deliveredTo` is the address as delivered,
	 * with any plus tag removed, so a reply can be sent from it.
	 */
	async resolveRecipient(rawAddress: string): Promise<ResolvedRecipient | null> {
		const { address } = splitSubaddress(rawAddress);

		const exact = this.db.select().from(mailboxes).where(eq(mailboxes.address, address)).get();
		if (exact) {
			return { mailbox: toMailbox(exact, this.aliasAddresses(exact.id), this.aliasNames(exact.id)), via: "mailbox", deliveredTo: address };
		}

		const alias = this.db.select().from(aliases).where(eq(aliases.address, address)).get();
		if (alias) {
			const row = this.mailboxRow(alias.mailboxId);
			if (row) return { mailbox: toMailbox(row, this.aliasAddresses(row.id), this.aliasNames(row.id)), via: "alias", deliveredTo: address };
		}

		const domain = domainOf(address);
		const domainRow = domain ? this.db.select().from(domains).where(eq(domains.domain, domain)).get() : undefined;
		const catchAllId = domainRow?.catchAllMailboxId;
		if (catchAllId) {
			const row = this.mailboxRow(catchAllId);
			if (row) return { mailbox: toMailbox(row, this.aliasAddresses(row.id), this.aliasNames(row.id)), via: "catchall", deliveredTo: address };
		}
		return null;
	}

	async createMailbox(input: { address: string; displayName: string; ownerEmail?: string }): Promise<Result<Mailbox>> {
		const address = normalizeAddress(input.address);
		const domain = domainOf(address);
		if (!this.db.select().from(domains).where(eq(domains.domain, domain)).get()) {
			return { ok: false, code: "invalid", message: `Add the domain ${domain} before creating mailboxes on it` };
		}
		if (this.db.select().from(aliases).where(eq(aliases.address, address)).get()) {
			return { ok: false, code: "conflict", message: `${address} is an alias; remove the alias first` };
		}

		const now = Date.now();
		const row = { id: crypto.randomUUID(), address, domain, displayName: input.displayName.trim(), createdAt: now };
		const created = this.ctx.storage.transactionSync(() => {
			const inserted = this.db.insert(mailboxes).values(row).onConflictDoNothing().returning().get();
			if (inserted && input.ownerEmail) {
				this.db
					.insert(mailboxMembers)
					.values({ mailboxId: row.id, userEmail: normalizeAddress(input.ownerEmail), role: "owner", createdAt: now })
					.run();
			}
			return inserted;
		});
		return created ? ok(toMailbox(created, [], {})) : { ok: false, code: "conflict", message: `Mailbox ${address} already exists` };
	}

	async deleteMailbox(id: string): Promise<Result<null>> {
		const now = Date.now();
		const deleted = this.ctx.storage.transactionSync(() => {
			// Foreign keys may not be enforced, so the dependants go explicitly.
			this.db.delete(aliases).where(eq(aliases.mailboxId, id)).run();
			this.db.delete(mailboxBackups).where(eq(mailboxBackups.mailboxId, id)).run();
			this.db.update(domains).set({ catchAllMailboxId: null }).where(eq(domains.catchAllMailboxId, id)).run();
			const row = this.db.delete(mailboxes).where(eq(mailboxes.id, id)).returning().get();
			// The mail and its R2 objects are erased by the alarm. The tombstone
			// survives a failed attempt so a transient error doesn't strand data.
			if (row) {
				this.db
					.insert(deletedMailboxes)
					.values({ id, deletedAt: now, attempts: 0, nextAttemptAt: now })
					.onConflictDoUpdate({ target: deletedMailboxes.id, set: { deletedAt: now, nextAttemptAt: now } })
					.run();
			}
			return row;
		});
		if (!deleted) return { ok: false, code: "not_found", message: "Mailbox not found" };
		await this.scheduleAlarm();
		return ok(null);
	}

	/** Purges due tombstones; a failed run is retried with a capped backoff. */
	async purgeDeletedMailboxes(): Promise<void> {
		const now = Date.now();
		const due = this.db
			.select({ id: deletedMailboxes.id, attempts: deletedMailboxes.attempts })
			.from(deletedMailboxes)
			.where(lte(deletedMailboxes.nextAttemptAt, now))
			.orderBy(asc(deletedMailboxes.nextAttemptAt))
			.limit(5)
			.all();
		if (!due.length) return;
		for (const { id, attempts } of due) {
			// A restore may have brought the mailbox back after its deletion.
			if (this.mailboxRow(id)) {
				this.db.delete(deletedMailboxes).where(eq(deletedMailboxes.id, id)).run();
				continue;
			}
			try {
				await this.env.MAILBOX.get(this.env.MAILBOX.idFromName(id)).purgeAll();
				this.db.delete(deletedMailboxes).where(eq(deletedMailboxes.id, id)).run();
			} catch (err) {
				const message = String(err);
				console.warn("Mailbox purge failed", id, message);
				const delay = Math.min(60 * 60_000, 60_000 * 2 ** Math.min(attempts, 6));
				this.db
					.update(deletedMailboxes)
					.set({ attempts: attempts + 1, lastError: message.slice(0, 500), nextAttemptAt: Date.now() + delay })
					.where(eq(deletedMailboxes.id, id))
					.run();
			}
		}
	}

	// ---- Aliases and catch-all ---------------------------------------------

	async listAliases(mailboxId?: string): Promise<Alias[]> {
		const query = this.db
			.select({ address: aliases.address, mailboxId: aliases.mailboxId, displayName: aliases.displayName })
			.from(aliases);
		const rows = mailboxId
			? query.where(eq(aliases.mailboxId, mailboxId)).orderBy(asc(aliases.address)).all()
			: query.orderBy(asc(aliases.address)).all();
		return rows.map((row) => ({ address: row.address, mailboxId: row.mailboxId, displayName: row.displayName ?? "" }));
	}

	/** A new address on a served domain that delivers to an existing mailbox. */
	async createAlias(rawAddress: string, mailboxId: string, displayName = ""): Promise<Result<Alias>> {
		const address = normalizeAddress(rawAddress);
		const domain = domainOf(address);
		if (!this.db.select().from(domains).where(eq(domains.domain, domain)).get()) {
			return { ok: false, code: "invalid", message: `Add the domain ${domain} before creating aliases on it` };
		}
		if (!this.mailboxRow(mailboxId)) return { ok: false, code: "not_found", message: "Mailbox not found" };
		if (this.db.select({ id: mailboxes.id }).from(mailboxes).where(eq(mailboxes.address, address)).get()) {
			return { ok: false, code: "conflict", message: `${address} already belongs to a mailbox` };
		}
		const name = displayName.trim().slice(0, 100);
		const inserted = this.db
			.insert(aliases)
			.values({ address, mailboxId, displayName: name || null, createdAt: Date.now() })
			.onConflictDoNothing()
			.returning()
			.get();
		return inserted
			? ok({ address: inserted.address, mailboxId: inserted.mailboxId, displayName: inserted.displayName ?? "" })
			: { ok: false, code: "conflict", message: `${address} is already an alias` };
	}

	/** Changes the name messages from an alias carry; an empty name uses the mailbox's. */
	async setAliasDisplayName(rawAddress: string, displayName: string): Promise<Result<Alias>> {
		const address = normalizeAddress(rawAddress);
		const name = displayName.trim().slice(0, 100);
		const row = this.db
			.update(aliases)
			.set({ displayName: name || null })
			.where(eq(aliases.address, address))
			.returning()
			.get();
		return row
			? ok({ address: row.address, mailboxId: row.mailboxId, displayName: row.displayName ?? "" })
			: { ok: false, code: "not_found", message: "Alias not found" };
	}

	async deleteAlias(rawAddress: string): Promise<Result<null>> {
		const deleted = this.db.delete(aliases).where(eq(aliases.address, normalizeAddress(rawAddress))).returning().get();
		return deleted ? ok(null) : { ok: false, code: "not_found", message: "Alias not found" };
	}

	/** Sets where unknown addresses on a domain go, or clears it with `null`. */
	async setCatchAll(rawDomain: string, mailboxId: string | null): Promise<Result<Domain>> {
		const domain = normalizeDomain(rawDomain);
		if (!this.db.select().from(domains).where(eq(domains.domain, domain)).get()) {
			return { ok: false, code: "not_found", message: `Domain ${domain} not found` };
		}
		if (mailboxId !== null) {
			const mailbox = this.mailboxRow(mailboxId);
			if (!mailbox) return { ok: false, code: "not_found", message: "Mailbox not found" };
			if (mailbox.domain !== domain) {
				return { ok: false, code: "invalid", message: `The catch-all must be a mailbox on ${domain}` };
			}
		}
		const row = this.db.update(domains).set({ catchAllMailboxId: mailboxId }).where(eq(domains.domain, domain)).returning().get();
		return row ? ok(row) : { ok: false, code: "not_found", message: `Domain ${domain} not found` };
	}

	// ---- Membership ------------------------------------------------------

	async listMembers(mailboxId: string): Promise<Member[]> {
		return this.db
			.select()
			.from(mailboxMembers)
			.where(eq(mailboxMembers.mailboxId, mailboxId))
			.orderBy(asc(mailboxMembers.userEmail))
			.all();
	}

	async setMember(mailboxId: string, rawEmail: string, role: MailboxRole): Promise<Result<Member>> {
		if (!(await this.getMailbox(mailboxId))) return { ok: false, code: "not_found", message: "Mailbox not found" };
		const row = { mailboxId, userEmail: normalizeAddress(rawEmail), role, createdAt: Date.now() };
		const saved = this.db
			.insert(mailboxMembers)
			.values(row)
			.onConflictDoUpdate({ target: [mailboxMembers.mailboxId, mailboxMembers.userEmail], set: { role } })
			.returning()
			.get();
		return ok(saved!);
	}

	async removeMember(mailboxId: string, rawEmail: string): Promise<Result<null>> {
		const email = normalizeAddress(rawEmail);
		const deleted = this.db
			.delete(mailboxMembers)
			.where(and(eq(mailboxMembers.mailboxId, mailboxId), eq(mailboxMembers.userEmail, email)))
			.returning()
			.get();
		if (!deleted) return { ok: false, code: "not_found", message: "Member not found" };
		this.reconcileWebhooksFor(email);
		return ok(null);
	}

	/** Mailboxes a user may open. Admins see every mailbox, as owner. */
	async mailboxesFor(rawEmail: string, isAdmin: boolean): Promise<MailboxAccess[]> {
		if (isAdmin) {
			return (await this.listMailboxes()).map((m) => ({ ...m, role: "owner" as const }));
		}
		const aliasesByMailbox = this.aliasMap();
		return this.db
			.select({
				id: mailboxes.id,
				address: mailboxes.address,
				domain: mailboxes.domain,
				displayName: mailboxes.displayName,
				createdAt: mailboxes.createdAt,
				role: mailboxMembers.role,
			})
			.from(mailboxMembers)
			.innerJoin(mailboxes, eq(mailboxes.id, mailboxMembers.mailboxId))
			.where(eq(mailboxMembers.userEmail, normalizeAddress(rawEmail)))
			.orderBy(asc(mailboxes.domain), asc(mailboxes.address))
			.all()
			.map((row) => ({
				...row,
				aliases: aliasesByMailbox.get(row.id)?.aliases ?? [],
				aliasNames: aliasesByMailbox.get(row.id)?.names ?? {},
			}));
	}

	/** The user's role on a mailbox, or null if they have no access. Admins are always owners. */
	async roleFor(mailboxId: string, rawEmail: string, isAdmin: boolean): Promise<MailboxRole | null> {
		if (isAdmin) return (await this.getMailbox(mailboxId)) ? "owner" : null;
		const row = this.db
			.select({ role: mailboxMembers.role })
			.from(mailboxMembers)
			.where(and(eq(mailboxMembers.mailboxId, mailboxId), eq(mailboxMembers.userEmail, normalizeAddress(rawEmail))))
			.get();
		return row?.role ?? null;
	}

	// ---- Extensions ------------------------------------------------------

	async listUserExtensions(rawEmail: string): Promise<Record<string, UserExtension>> {
		const rows = this.db.select().from(userExtensions).where(eq(userExtensions.userEmail, normalizeAddress(rawEmail))).all();
		return Object.fromEntries(rows.map((r) => [r.extensionId, { enabled: r.enabled, settings: r.settings, secret: r.secret }]));
	}

	async getUserExtension(rawEmail: string, extensionId: string): Promise<UserExtension | null> {
		const row = this.db
			.select()
			.from(userExtensions)
			.where(and(eq(userExtensions.userEmail, normalizeAddress(rawEmail)), eq(userExtensions.extensionId, extensionId)))
			.get();
		return row ? { enabled: row.enabled, settings: row.settings, secret: row.secret } : null;
	}

	async saveUserExtension(rawEmail: string, extensionId: string, value: UserExtension): Promise<void> {
		const row = { userEmail: normalizeAddress(rawEmail), extensionId, ...value, updatedAt: Date.now() };
		this.db
			.insert(userExtensions)
			.values(row)
			.onConflictDoUpdate({
				target: [userExtensions.userEmail, userExtensions.extensionId],
				set: { enabled: row.enabled, settings: row.settings, secret: row.secret, updatedAt: row.updatedAt },
			})
			.run();
	}

	// ---- Per-person flags and the release cache --------------------------

	/** A small saved value for a person, or null. Used by the update dot. */
	async getFlag(rawEmail: string, key: string): Promise<string | null> {
		const row = this.db
			.select({ value: userFlags.value })
			.from(userFlags)
			.where(and(eq(userFlags.userEmail, normalizeAddress(rawEmail)), eq(userFlags.key, key)))
			.get();
		return row?.value ?? null;
	}

	async setFlag(rawEmail: string, key: string, value: string): Promise<void> {
		const row = { userEmail: normalizeAddress(rawEmail), key, value, updatedAt: Date.now() };
		this.db
			.insert(userFlags)
			.values(row)
			.onConflictDoUpdate({
				target: [userFlags.userEmail, userFlags.key],
				set: { value: row.value, updatedAt: row.updatedAt },
			})
			.run();
	}

	/** The last GitHub check, whatever its age; the caller decides whether it is still fresh. */
	async getUpdateCache(): Promise<{ payload: string; checkedAt: number } | null> {
		const row = this.db
			.select({ payload: updateCache.payload, checkedAt: updateCache.checkedAt })
			.from(updateCache)
			.where(eq(updateCache.id, 1))
			.get();
		return row ?? null;
	}

	async saveUpdateCache(payload: string, checkedAt: number): Promise<void> {
		this.db
			.insert(updateCache)
			.values({ id: 1, payload, checkedAt })
			.onConflictDoUpdate({ target: updateCache.id, set: { payload, checkedAt } })
			.run();
	}

	// ---- Provider delivery messages --------------------------------------

	/**
	 * Remembers which mailbox a provider Message-ID belongs to. The Queue
	 * consumer reads this map when a delivery event arrives.
	 */
	async recordProviderMessage(providerMessageId: string, mailboxId: string, messageId: string): Promise<void> {
		if (!providerMessageId) return;
		this.db
			.insert(providerMessages)
			.values({ providerMessageId, mailboxId, messageId, createdAt: Date.now() })
			.onConflictDoUpdate({
				target: providerMessages.providerMessageId,
				set: { mailboxId, messageId, createdAt: Date.now() },
			})
			.run();
	}

	async lookupProviderMessage(providerMessageId: string): Promise<{ mailboxId: string; messageId: string } | null> {
		const row = this.db
			.select({ mailboxId: providerMessages.mailboxId, messageId: providerMessages.messageId })
			.from(providerMessages)
			.where(eq(providerMessages.providerMessageId, providerMessageId))
			.get();
		return row ?? null;
	}

	private pruneProviderMessages(cutoff: number): void {
		this.ctx.storage.sql.exec(
			"DELETE FROM provider_messages WHERE provider_message_id IN (SELECT provider_message_id FROM provider_messages WHERE created_at < ? LIMIT 1000)",
			cutoff,
		);
	}

	// ---- API tokens -------------------------------------------------------
	async listApiTokens(): Promise<ApiToken[]> {
		return this.db.select().from(apiTokens).orderBy(desc(apiTokens.createdAt)).all().map(toApiToken);
	}

	/** The token row, including the secret hash; only the Worker's auth code should see it. */
	async getApiToken(id: string): Promise<(ApiToken & { secretHash: string }) | null> {
		const row = this.db.select().from(apiTokens).where(eq(apiTokens.id, id)).get();
		return row ? { ...toApiToken(row), secretHash: row.secretHash } : null;
	}

	async createApiToken(input: {
		id: string;
		name: string;
		email: string;
		scopes: Scope[];
		mailboxIds: string[];
		secretHash: string;
		createdBy: string;
		expiresAt: number | null;
	}): Promise<ApiToken> {
		const row = this.db
			.insert(apiTokens)
			.values({
				id: input.id,
				name: input.name,
				userEmail: normalizeAddress(input.email),
				scopes: JSON.stringify(input.scopes),
				mailboxIds: JSON.stringify(input.mailboxIds),
				secretHash: input.secretHash,
				createdBy: normalizeAddress(input.createdBy),
				createdAt: Date.now(),
				expiresAt: input.expiresAt,
			})
			.returning()
			.get();
		return toApiToken(row!);
	}

	/** Records a use, at most about once a minute per token. */
	async touchApiToken(id: string, ip: string | null): Promise<void> {
		this.db.update(apiTokens).set({ lastUsedAt: Date.now(), lastUsedIp: ip }).where(eq(apiTokens.id, id)).run();
	}

	async revokeApiToken(id: string): Promise<boolean> {
		const row = this.db
			.update(apiTokens)
			.set({ revokedAt: Date.now() })
			.where(and(eq(apiTokens.id, id), sql`${apiTokens.revokedAt} IS NULL`))
			.returning()
			.get();
		// An endpoint created through this token is re-scoped with the person it acts for.
		if (row) this.reconcileWebhooksFor(row.userEmail);
		return !!row;
	}

	// ---- Push notifications ------------------------------------------------

	private vapid: Promise<VapidKeys> | null = null;

	/** This install's VAPID key pair, made the first time anyone asks. */
	async vapidKeys(): Promise<VapidKeys> {
		this.vapid ??= (async () => {
			const row = this.db.select().from(serverKeys).where(eq(serverKeys.name, "vapid")).get();
			if (row) return JSON.parse(row.value) as VapidKeys;
			const keys = await generateVapidKeys();
			// Two first requests can race through the await above; keep whichever was stored first.
			this.db.insert(serverKeys).values({ name: "vapid", value: JSON.stringify(keys), createdAt: Date.now() }).onConflictDoNothing().run();
			return JSON.parse(this.db.select().from(serverKeys).where(eq(serverKeys.name, "vapid")).get()!.value) as VapidKeys;
		})();
		return this.vapid;
	}

	/**
	 * Saves a browser's subscription for `mailboxIds` (already checked against the user's
	 * access). A browser belongs to whoever subscribed it last.
	 */
	async savePushSubscription(
		rawEmail: string,
		sub: PushSubscriptionKeys,
		mailboxIds: string[],
		replaces?: string,
		preferences?: Partial<PushPreferences>,
	): Promise<PushPreferences> {
		const now = Date.now();
		const userEmail = normalizeAddress(rawEmail);
		return this.ctx.storage.transactionSync(() => {
			const existing = this.db.select().from(pushSubscriptions).where(eq(pushSubscriptions.endpoint, sub.endpoint)).get();
			const replaced =
				replaces && replaces !== sub.endpoint
					? this.db
							.select()
							.from(pushSubscriptions)
							.where(and(eq(pushSubscriptions.endpoint, replaces), eq(pushSubscriptions.userEmail, userEmail)))
							.get()
					: undefined;
			if (replaces && replaces !== sub.endpoint) {
				this.db
					.delete(pushSubscriptions)
					.where(and(eq(pushSubscriptions.endpoint, replaces), eq(pushSubscriptions.userEmail, userEmail)))
					.run();
			}
			if (!mailboxIds.length) {
				this.db.delete(pushSubscriptions).where(eq(pushSubscriptions.endpoint, sub.endpoint)).run();
				return { ...DEFAULT_PUSH_PREFERENCES };
			}
			// Only carry choices over for the same person. A new owner of a shared
			// browser starts with every kind on.
			const previous = existing?.userEmail === userEmail ? existing : replaced;
			const savedPreferences = mergePushPreferences(parsePushPreferences(previous?.preferences), preferences);
			const row = {
				...sub,
				userEmail,
				mailboxIds: JSON.stringify(mailboxIds),
				preferences: JSON.stringify(savedPreferences),
				createdAt: now,
				updatedAt: now,
			};
			this.db
				.insert(pushSubscriptions)
				.values(row)
				.onConflictDoUpdate({
					target: pushSubscriptions.endpoint,
					set: {
						userEmail,
						p256dh: sub.p256dh,
						auth: sub.auth,
						mailboxIds: row.mailboxIds,
						preferences: row.preferences,
						updatedAt: now,
					},
				})
				.run();
			return savedPreferences;
		});
	}

	/** This user's subscription for a browser, if it is theirs. */
	async getPushSubscription(
		rawEmail: string,
		endpoint: string,
	): Promise<(PushSubscriptionKeys & { mailboxIds: string[]; preferences: PushPreferences }) | null> {
		const row = this.db
			.select()
			.from(pushSubscriptions)
			.where(and(eq(pushSubscriptions.endpoint, endpoint), eq(pushSubscriptions.userEmail, normalizeAddress(rawEmail))))
			.get();
		return row
			? {
					endpoint: row.endpoint,
					p256dh: row.p256dh,
					auth: row.auth,
					mailboxIds: JSON.parse(row.mailboxIds),
					preferences: parsePushPreferences(row.preferences),
				}
			: null;
	}

	/** Forgets a browser: one the user turned off, or one its push service says is gone. */
	async removePushSubscription(endpoint: string, rawEmail?: string): Promise<void> {
		this.db
			.delete(pushSubscriptions)
			.where(
				rawEmail === undefined
					? eq(pushSubscriptions.endpoint, endpoint)
					: and(eq(pushSubscriptions.endpoint, endpoint), eq(pushSubscriptions.userEmail, normalizeAddress(rawEmail))),
			)
			.run();
	}

	/** Browsers to notify about new mail in a mailbox: subscribed to it, and still allowed to open it. */
	async pushTargets(
		mailboxId: string,
		admins: string[],
	): Promise<(PushSubscriptionKeys & { userEmail: string; preferences: PushPreferences })[]> {
		const rows = this.db
			.select()
			.from(pushSubscriptions)
			.where(sql`EXISTS (SELECT 1 FROM json_each(${pushSubscriptions.mailboxIds}) WHERE value = ${mailboxId})`)
			.all();
		if (!rows.length) return [];
		const members = new Set(
			this.db
				.select({ email: mailboxMembers.userEmail })
				.from(mailboxMembers)
				.where(and(eq(mailboxMembers.mailboxId, mailboxId), inArray(mailboxMembers.userEmail, [...new Set(rows.map((r) => r.userEmail))])))
				.all()
				.map((r) => r.email),
		);
		const adminSet = new Set(admins.map(normalizeAddress));
		const exists = adminSet.size > 0 && !!(await this.getMailbox(mailboxId));
		return rows
			.filter((r) => members.has(r.userEmail) || (exists && adminSet.has(r.userEmail)))
			.map((r) => ({
				endpoint: r.endpoint,
				p256dh: r.p256dh,
				auth: r.auth,
				userEmail: r.userEmail,
				preferences: parsePushPreferences(r.preferences),
			}));
	}

	// ---- Webhook endpoints -------------------------------------------------

	private endpointRow(id: string): typeof webhookEndpoints.$inferSelect | undefined {
		return this.db.select().from(webhookEndpoints).where(eq(webhookEndpoints.id, id)).get();
	}

	async listWebhookEndpoints(): Promise<WebhookEndpoint[]> {
		const rows = this.db.select().from(webhookEndpoints).orderBy(asc(webhookEndpoints.createdAt)).all();
		return rows.map((row) => toWebhookEndpoint(row, this.lastDelivery(row.id)));
	}

	async getWebhookEndpoint(id: string): Promise<WebhookEndpoint | null> {
		const row = this.endpointRow(id);
		return row ? toWebhookEndpoint(row, this.lastDelivery(row.id)) : null;
	}

	/** The sealed secret is only read by the delivery code and tests. */
	async getWebhookSecret(id: string): Promise<string | null> {
		const row = this.endpointRow(id);
		return row ? openSecret(this.env, row.secretSealed, `webhook:${id}`) : null;
	}

	async createWebhookEndpoint(input: {
		name: string;
		url: string;
		events: WebhookEventType[];
		mailboxIds: string[];
		secret: string;
		createdBy: string;
	}): Promise<WebhookEndpoint> {
		const id = crypto.randomUUID();
		const secretSealed = await sealSecret(this.env, input.secret, `webhook:${id}`);
		const row = this.db
			.insert(webhookEndpoints)
			.values({
				id,
				name: input.name,
				url: input.url,
				events: JSON.stringify(input.events),
				mailboxIds: JSON.stringify(input.mailboxIds),
				secretSealed,
				enabled: true,
				createdAt: Date.now(),
				createdBy: normalizeAddress(input.createdBy),
			})
			.returning()
			.get();
		return toWebhookEndpoint(row!, null);
	}

	async updateWebhookEndpoint(
		id: string,
		patch: Partial<{ name: string; url: string; events: WebhookEventType[]; mailboxIds: string[]; enabled: boolean }>,
	): Promise<WebhookEndpoint | null> {
		const values: Partial<typeof webhookEndpoints.$inferInsert> = {};
		if (patch.name !== undefined) values.name = patch.name;
		if (patch.url !== undefined) values.url = patch.url;
		if (patch.events !== undefined) values.events = JSON.stringify(patch.events);
		if (patch.mailboxIds !== undefined) values.mailboxIds = JSON.stringify(patch.mailboxIds);
		if (patch.enabled !== undefined) {
			values.enabled = patch.enabled;
			// Turning it back on gives it a fresh chance; turning it off stops time-based work.
			if (patch.enabled) Object.assign(values, resetFailureState(), { disabledAt: null });
			else values.disabledAt = Date.now();
		}
		if (!Object.keys(values).length) return this.getWebhookEndpoint(id);
		const row = this.db.update(webhookEndpoints).set(values).where(eq(webhookEndpoints.id, id)).returning().get();
		if (!row) return null;
		// A disabled endpoint should not keep retrying; its pending deliveries are settled.
		if (row.enabled === false) {
			this.db
				.update(webhookDeliveries)
				.set({ status: "failed", nextAttemptAt: null, error: "The endpoint is disabled", updatedAt: Date.now() })
				.where(and(eq(webhookDeliveries.endpointId, id), eq(webhookDeliveries.status, "pending")))
				.run();
			await this.scheduleAlarm();
		}
		return toWebhookEndpoint(row, this.lastDelivery(id));
	}

	async deleteWebhookEndpoint(id: string): Promise<boolean> {
		const deleted = this.ctx.storage.transactionSync(() => {
			this.db.delete(webhookDeliveries).where(eq(webhookDeliveries.endpointId, id)).run();
			const row = this.db.delete(webhookEndpoints).where(eq(webhookEndpoints.id, id)).returning().get();
			return !!row;
		});
		if (deleted) await this.scheduleAlarm();
		return deleted;
	}

	/** Replaces the signing secret; the old one stops verifying immediately. */
	async rotateWebhookSecret(id: string, secret: string): Promise<boolean> {
		const secretSealed = await sealSecret(this.env, secret, `webhook:${id}`);
		const row = this.db.update(webhookEndpoints).set({ secretSealed }).where(eq(webhookEndpoints.id, id)).returning().get();
		return !!row;
	}

	// ---- Webhook fan-out and delivery --------------------------------------

	/** A person's current role in one mailbox, including the admin override. */
	private mailboxRoleOf(mailboxId: string, rawEmail: string): MailboxRole | null {
		const email = normalizeAddress(rawEmail);
		if (adminEmails(this.env).has(email)) return "owner";
		if (this.db.select({ email: admins.email }).from(admins).where(eq(admins.email, email)).get()) return "owner";
		const row = this.db
			.select({ role: mailboxMembers.role })
			.from(mailboxMembers)
			.where(and(eq(mailboxMembers.mailboxId, mailboxId), eq(mailboxMembers.userEmail, email)))
			.get();
		return row?.role ?? null;
	}

	/**
	 * Drops mailbox IDs the endpoint's creator can no longer reach, and disables
	 * the endpoint when none are left. Called after a member removal or token
	 * revocation. Delivery also re-checks the role on every event.
	 */
	private reconcileWebhooksFor(rawEmail: string): void {
		const email = normalizeAddress(rawEmail);
		const endpoints = this.db
			.select()
			.from(webhookEndpoints)
			.where(and(eq(webhookEndpoints.enabled, true), eq(webhookEndpoints.createdBy, email)))
			.all();
		for (const endpoint of endpoints) {
			const scope = JSON.parse(endpoint.mailboxIds) as string[];
			// An empty list means every mailbox; delivery still checks the role.
			if (!scope.length) continue;
			const kept = scope.filter((id) => this.mailboxRoleOf(id, email));
			if (kept.length === scope.length) continue;
			if (kept.length === 0) {
				this.db.update(webhookEndpoints).set({ enabled: false }).where(eq(webhookEndpoints.id, endpoint.id)).run();
				continue;
			}
			this.db
				.update(webhookEndpoints)
				.set({ mailboxIds: JSON.stringify(kept) })
				.where(eq(webhookEndpoints.id, endpoint.id))
				.run();
		}
	}

	/**
	 * Turns events from one mailbox into pending deliveries for every enabled
	 * endpoint that wants that type and covers the mailbox. The unique
	 * `(endpoint_id, event_id)` index makes a retried fan-out a no-op.
	 */
	async enqueueWebhookEvents(mailboxId: string, events: WebhookEvent[]): Promise<number> {
		if (!events.length) return 0;
		const endpoints = this.db.select().from(webhookEndpoints).where(eq(webhookEndpoints.enabled, true)).all();
		const now = Date.now();
		let created = 0;
		const touched = new Set<string>();
		this.ctx.storage.transactionSync(() => {
			for (const endpoint of endpoints) {
				const wanted = new Set(JSON.parse(endpoint.events) as WebhookEventType[]);
				const scope = JSON.parse(endpoint.mailboxIds) as string[];
				if (scope.length && !scope.includes(mailboxId)) continue;
				// The endpoint acts for the person who created it. If that person
				// has lost their role, their hook stops receiving this mailbox.
				if (!this.mailboxRoleOf(mailboxId, endpoint.createdBy)) continue;
				for (const event of events) {
					if (!wanted.has(event.type)) continue;
					const inserted = this.db
						.insert(webhookDeliveries)
						.values({
							id: crypto.randomUUID(),
							endpointId: endpoint.id,
							eventId: event.id,
							type: event.type,
							payload: JSON.stringify(event),
							status: "pending",
							attempts: 0,
							nextAttemptAt: now,
							createdAt: now,
							updatedAt: now,
						})
						.onConflictDoNothing()
						.returning({ id: webhookDeliveries.id })
						.get();
					if (inserted) {
						created++;
						touched.add(endpoint.id);
					}
				}
			}
			// Keep every pending delivery. Only settled rows are pruned, so a burst
			// of events can never silently delete work that has not been sent yet.
			// A very large backlog is bounded by marking its oldest rows failed with
			// a visible reason, not by dropping them.
			for (const id of touched) {
				this.ctx.storage.sql.exec(
					`DELETE FROM webhook_deliveries WHERE endpoint_id = ?1 AND status IN ('success', 'failed') AND id NOT IN (
						SELECT id FROM webhook_deliveries
						WHERE endpoint_id = ?1 AND status IN ('success', 'failed')
						ORDER BY created_at DESC, rowid DESC LIMIT 100
					)`,
					id,
				);
				const pending = this.ctx.storage.sql
					.exec<{ n: number }>("SELECT COUNT(*) AS n FROM webhook_deliveries WHERE endpoint_id = ? AND status = 'pending'", id)
					.one().n;
				if (pending > WEBHOOK_PENDING_LIMIT) {
					this.ctx.storage.sql.exec(
						`UPDATE webhook_deliveries SET status = 'failed', next_attempt_at = NULL, error = ?, updated_at = ?
						 WHERE id IN (
							SELECT id FROM webhook_deliveries WHERE endpoint_id = ? AND status = 'pending'
							ORDER BY created_at ASC, rowid ASC LIMIT ?
						 )`,
						"Delivery backlog overflow",
						now,
						id,
						pending - WEBHOOK_PENDING_LIMIT,
					);
				}
			}
		});
		if (created) await this.scheduleAlarm();
		return created;
	}

	async listWebhookDeliveries(endpointId: string, limit = 50): Promise<WebhookDelivery[]> {
		const capped = Math.min(Math.max(Math.trunc(limit), 1), 100);
		return this.db
			.select()
			.from(webhookDeliveries)
			.where(eq(webhookDeliveries.endpointId, endpointId))
			.orderBy(desc(webhookDeliveries.createdAt))
			.limit(capped)
			.all()
			.map(toWebhookDelivery);
	}

	/** Pending and failed delivery counts, plus the newest failures. */
	async webhookJobView(limit = 10): Promise<AdminJobs["webhooks"]> {
		const counts = { pending: 0, failed: 0 };
		const rows = this.db
			.select({ status: webhookDeliveries.status, n: sql<number>`count(*)` })
			.from(webhookDeliveries)
			.where(inArray(webhookDeliveries.status, ["pending", "failed"]))
			.groupBy(webhookDeliveries.status)
			.all();
		for (const row of rows) {
			if (row.status === "pending" || row.status === "failed") counts[row.status] = Number(row.n);
		}
		const failed = this.db
			.select({
				id: webhookDeliveries.id,
				endpointId: webhookDeliveries.endpointId,
				endpointName: webhookEndpoints.name,
				type: webhookDeliveries.type,
				attempts: webhookDeliveries.attempts,
				responseStatus: webhookDeliveries.responseStatus,
				error: webhookDeliveries.error,
				updatedAt: webhookDeliveries.updatedAt,
			})
			.from(webhookDeliveries)
			.leftJoin(webhookEndpoints, eq(webhookDeliveries.endpointId, webhookEndpoints.id))
			.where(eq(webhookDeliveries.status, "failed"))
			.orderBy(desc(webhookDeliveries.updatedAt), desc(webhookDeliveries.id))
			.limit(Math.min(Math.max(Math.trunc(limit), 1), 50))
			.all()
			.map((row) => ({
				...row,
				endpointName: row.endpointName ?? "Deleted endpoint",
				type: row.type as WebhookEventType,
			}));
		return { counts, failed };
	}

	// ---- Inbound repairs ---------------------------------------------------

	/** Records or updates a repair job. A null error keeps the last one seen. */
	async recordInboundRepair(job: InboundRepairJob, status: "pending" | "failed", error: string | null): Promise<void> {
		const now = Date.now();
		this.db
			.insert(inboundRepairs)
			.values({
				id: job.id,
				mailboxId: job.mailboxId,
				job: JSON.stringify(job),
				status,
				error,
				size: job.size,
				receivedAt: job.receivedAt,
				updatedAt: now,
			})
			.onConflictDoUpdate({
				target: inboundRepairs.id,
				set: { status, error: sql`coalesce(${error}, ${inboundRepairs.error})`, updatedAt: now },
			})
			.run();
	}

	async resolveInboundRepair(id: string): Promise<void> {
		this.db.delete(inboundRepairs).where(eq(inboundRepairs.id, id)).run();
	}

	async getInboundRepair(id: string): Promise<InboundRepairJob | null> {
		const row = this.db.select({ job: inboundRepairs.job }).from(inboundRepairs).where(eq(inboundRepairs.id, id)).get();
		return row ? (JSON.parse(row.job) as InboundRepairJob) : null;
	}

	async inboundRepairJobView(limit = 10): Promise<AdminJobs["inbound"]> {
		const counts = { pending: 0, failed: 0 };
		const rows = this.db
			.select({ status: inboundRepairs.status, n: sql<number>`count(*)` })
			.from(inboundRepairs)
			.groupBy(inboundRepairs.status)
			.all();
		for (const row of rows) counts[row.status] = Number(row.n);
		const failed = this.db
			.select({
				id: inboundRepairs.id,
				mailboxId: inboundRepairs.mailboxId,
				address: mailboxes.address,
				status: inboundRepairs.status,
				error: inboundRepairs.error,
				size: inboundRepairs.size,
				receivedAt: inboundRepairs.receivedAt,
				updatedAt: inboundRepairs.updatedAt,
			})
			.from(inboundRepairs)
			.leftJoin(mailboxes, eq(inboundRepairs.mailboxId, mailboxes.id))
			.where(eq(inboundRepairs.status, "failed"))
			.orderBy(desc(inboundRepairs.updatedAt), desc(inboundRepairs.id))
			.limit(Math.min(Math.max(Math.trunc(limit), 1), 50))
			.all();
		return { counts, failed };
	}

	async getWebhookDelivery(id: string): Promise<WebhookDelivery | null> {
		const row = this.deliveryRow(id);
		return row ? toWebhookDelivery(row) : null;
	}

	/** Sends a sample event now and returns what the endpoint answered. */
	async testWebhookEndpoint(id: string): Promise<{ deliveryId: string; result: WebhookAttemptResult } | null> {
		const endpoint = this.endpointRow(id);
		if (!endpoint) return null;
		const mailboxIds = JSON.parse(endpoint.mailboxIds) as string[];
		const firstMailbox = mailboxIds[0] ? await this.getMailbox(mailboxIds[0]) : null;
		const now = Date.now();
		const event: WebhookEvent = {
			id: `evt_test_${crypto.randomUUID()}`,
			type: "message.received",
			created_at: now,
			mailbox: mailboxIds[0] ?? "test",
			data: {
				id: "test-message",
				thread_id: "test-thread",
				from: "sender@example.com",
				from_name: "Example Sender",
				to: [firstMailbox?.address ?? "you@example.com"],
				cc: [],
				subject: "Test webhook",
				snippet: "This is a test event from the Webhooks panel.",
				has_attachments: false,
				labels: ["INBOX", "UNREAD"],
				folder: "inbox",
				spam: false,
				detail: { reason: "Test delivery" },
			},
		};
		const deliveryId = crypto.randomUUID();
		this.db
			.insert(webhookDeliveries)
			.values({
				id: deliveryId,
				endpointId: id,
				eventId: event.id,
				type: event.type,
				payload: JSON.stringify(event),
				status: "pending",
				attempts: 0,
				nextAttemptAt: now,
				createdAt: now,
				updatedAt: now,
			})
			.run();
		// A test attempt is still a delivery; keep the log bounded like any other.
		this.ctx.storage.sql.exec(
			`DELETE FROM webhook_deliveries WHERE endpoint_id = ?1 AND id NOT IN (
				SELECT id FROM webhook_deliveries WHERE endpoint_id = ?1 ORDER BY created_at DESC, rowid DESC LIMIT 100
			)`,
			id,
		);
		const result = await this.attemptDelivery(deliveryId, now, { force: true, ignoreEnabled: true });
		return { deliveryId, result: result ?? failedAttempt(deliveryId, "The delivery could not be created") };
	}

	/** Puts a settled delivery back in the queue and tries it once now. */
	async retryWebhookDelivery(deliveryId: string): Promise<WebhookAttemptResult | null> {
		const row = this.deliveryRow(deliveryId);
		if (!row) return null;
		const now = Date.now();
		this.db
			.update(webhookDeliveries)
			.set({ status: "pending", attempts: 0, nextAttemptAt: now, error: null, responseStatus: null, updatedAt: now })
			.where(eq(webhookDeliveries.id, deliveryId))
			.run();
		return this.attemptDelivery(deliveryId, now, { force: true, ignoreEnabled: true });
	}

	private deliveryRow(id: string): typeof webhookDeliveries.$inferSelect | undefined {
		return this.db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, id)).get();
	}

	private lastDelivery(endpointId: string): WebhookDeliverySummary | null {
		const row = this.db
			.select()
			.from(webhookDeliveries)
			.where(eq(webhookDeliveries.endpointId, endpointId))
			.orderBy(desc(webhookDeliveries.createdAt))
			.limit(1)
			.get();
		if (!row) return null;
		const { payload: _payload, ...summary } = row;
		return {
			id: summary.id,
			eventId: summary.eventId,
			type: summary.type as WebhookEventType,
			status: summary.status as WebhookDelivery["status"],
			attempts: summary.attempts,
			responseStatus: summary.responseStatus,
			updatedAt: summary.updatedAt,
		};
	}

	/**
	 * Makes one HTTP attempt for a pending delivery. Public so the alarm, the
	 * "Send test" button, a manual retry and tests all use the same path.
	 */
	async attemptDelivery(
		deliveryId: string,
		now = Date.now(),
		options: { force?: boolean; ignoreEnabled?: boolean } = {},
	): Promise<WebhookAttemptResult | null> {
		let row = this.deliveryRow(deliveryId);
		if (!row) return null;
		if (row.status !== "pending") return settledAttempt(row);
		if (!options.force && row.nextAttemptAt !== null && row.nextAttemptAt > now) return settledAttempt(row);

		const endpoint = this.endpointRow(row.endpointId);
		if (!endpoint) return this.settle(deliveryId, "failed", now, { error: "The endpoint was deleted" });
		if (!endpoint.enabled && !options.ignoreEnabled) {
			return this.settle(deliveryId, "failed", now, { error: "The endpoint is disabled" });
		}

		const attempts = row.attempts + 1;
		// Re-check before every send: a saved endpoint's host may later change meaning.
		const allowed = checkOutboundUrl(endpoint.url, { appOrigin: this.env.APP_ORIGIN });
		if (!allowed.ok) {
			return this.failAttempt(deliveryId, endpoint.id, attempts, now, { error: allowed.reason });
		}
		if (!options.force) {
			// Lease the row so a concurrent alarm and manual retry don't both send it.
			const claimed = this.db
				.update(webhookDeliveries)
				.set({ nextAttemptAt: now + WEBHOOK_CLAIM_MS, updatedAt: now })
				.where(
					and(
						eq(webhookDeliveries.id, deliveryId),
						eq(webhookDeliveries.status, "pending"),
						or(isNull(webhookDeliveries.nextAttemptAt), lte(webhookDeliveries.nextAttemptAt, now)),
					),
				)
				.returning({ id: webhookDeliveries.id })
				.get();
			if (!claimed) {
				row = this.deliveryRow(deliveryId) ?? row;
				return settledAttempt(row);
			}
		}

		const secret = await openSecret(this.env, endpoint.secretSealed, `webhook:${endpoint.id}`);
		if (!secret) {
			return this.failAttempt(deliveryId, endpoint.id, attempts, now, { error: "The signing secret can't be opened" });
		}

		const timestamp = Math.floor(now / 1000);
		const headers = await webhookHeaders({
			secret,
			eventType: row.type as WebhookEventType,
			deliveryId: row.id,
			timestamp,
			attempt: attempts,
			body: row.payload,
		});

		let responseStatus: number | null = null;
		let error: string | null = null;
		try {
			const response = await webhookTransport.send(endpoint.url, {
				method: "POST",
				headers,
				body: row.payload,
				redirect: "manual",
				signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
			});
			responseStatus = response.status;
			if (response.status >= 200 && response.status < 300) {
				return this.succeed(deliveryId, endpoint.id, attempts, now, { responseStatus });
			}
			error = `HTTP ${response.status}`;
		} catch (err) {
			error = (err instanceof Error ? err.message : String(err)).slice(0, 500) || "The request failed";
		}
		return this.failAttempt(deliveryId, endpoint.id, attempts, now, { responseStatus, error });
	}

	private succeed(
		deliveryId: string,
		endpointId: string,
		attempts: number,
		now: number,
		extra: { responseStatus: number },
	): WebhookAttemptResult {
		this.ctx.storage.transactionSync(() => {
			this.db
				.update(webhookDeliveries)
				.set({
					status: "success",
					attempts,
					nextAttemptAt: null,
					responseStatus: extra.responseStatus,
					error: null,
					updatedAt: now,
				})
				.where(eq(webhookDeliveries.id, deliveryId))
				.run();
			this.db.update(webhookEndpoints).set(resetFailureState()).where(eq(webhookEndpoints.id, endpointId)).run();
		});
		void this.scheduleAlarm();
		return {
			deliveryId,
			ok: true,
			status: extra.responseStatus,
			error: null,
			attempts,
			final: true,
			nextAttemptAt: null,
			endpointDisabled: false,
		};
	}

	private failAttempt(
		deliveryId: string,
		endpointId: string,
		attempts: number,
		now: number,
		extra: { responseStatus?: number | null; error: string },
	): WebhookAttemptResult {
		const final = attempts >= WEBHOOK_MAX_ATTEMPTS;
		const nextAttemptAt = nextAttemptAtFor(attempts, now);
		const endpoint = this.endpointRow(endpointId);		const streak = endpoint
			? nextFailureState(
					{
						consecutiveFailures: endpoint.consecutiveFailures,
						failingSince: endpoint.failingSince,
						disabledAt: endpoint.disabledAt,
					},
					now,
				)
			: null;
		const disable = !!streak?.disable;
		this.ctx.storage.transactionSync(() => {
			this.db
				.update(webhookDeliveries)
				.set({
					status: final || disable ? "failed" : "pending",
					attempts,
					nextAttemptAt: disable ? null : nextAttemptAt,
					responseStatus: extra.responseStatus ?? null,
					error: extra.error,
					updatedAt: now,
				})
				.where(eq(webhookDeliveries.id, deliveryId))
				.run();
			if (endpoint) {
				this.db
					.update(webhookEndpoints)
					.set({
						consecutiveFailures: streak!.consecutiveFailures,
						failingSince: streak!.failingSince,
						disabledAt: streak!.disabledAt,
						enabled: disable ? false : endpoint.enabled,
					})
					.where(eq(webhookEndpoints.id, endpointId))
					.run();
			}
			if (disable) {
				// Nothing else for this endpoint should keep retrying into the void.
				this.db
					.update(webhookDeliveries)
					.set({ status: "failed", nextAttemptAt: null, error: "The endpoint was disabled after repeated failures", updatedAt: now })
					.where(and(eq(webhookDeliveries.endpointId, endpointId), eq(webhookDeliveries.status, "pending")))
					.run();
			}
		});
		void this.scheduleAlarm();
		return {
			deliveryId,
			ok: false,
			status: extra.responseStatus ?? null,
			error: extra.error,
			attempts,
			final: final || disable,
			nextAttemptAt: disable ? null : nextAttemptAt,
			endpointDisabled: disable,
		};
	}

	private settle(
		deliveryId: string,
		status: "failed",
		now: number,
		extra: { error: string },
	): WebhookAttemptResult {
		const row = this.deliveryRow(deliveryId);
		this.db
			.update(webhookDeliveries)
			.set({ status, nextAttemptAt: null, error: extra.error, updatedAt: now })
			.where(eq(webhookDeliveries.id, deliveryId))
			.run();
		return {
			deliveryId,
			ok: false,
			status: null,
			error: extra.error,
			attempts: row?.attempts ?? 0,
			final: true,
			nextAttemptAt: null,
			endpointDisabled: false,
		};
	}

	/** Runs due purges and deliveries. The alarm stays armed for the next one. */
	async alarm(): Promise<void> {
		await this.purgeDeletedMailboxes();
		this.pruneProviderMessages(Date.now() - PROVIDER_MESSAGE_TTL_MS);
		if (!(await this.webhookDeliveryPaused())) {
			const now = Date.now();
			const due = this.db
				.select({ id: webhookDeliveries.id })
				.from(webhookDeliveries)
				.where(
					and(
						eq(webhookDeliveries.status, "pending"),
						or(isNull(webhookDeliveries.nextAttemptAt), lte(webhookDeliveries.nextAttemptAt, now)),
					),
				)
				.orderBy(asc(webhookDeliveries.nextAttemptAt))
				.limit(20)
				.all();
			for (const { id } of due) {
				try {
					await this.attemptDelivery(id, Date.now());
				} catch (err) {
					console.warn("Webhook delivery failed", String(err));
				}
			}
		}
		await this.runBackupQueue().catch((err) => console.warn("Mailbox backup run failed", String(err)));
		await this.scheduleAlarm();
	}

	private async webhookDeliveryPaused(): Promise<boolean> {
		return (await this.ctx.storage.get<boolean>("webhook:paused")) === true;
	}

	/**
	 * Tests drive attempts themselves; a running alarm would race them. Also
	 * useful to stop all outbound webhook traffic at once.
	 */
	async pauseWebhookDeliveries(paused: boolean): Promise<void> {
		await this.ctx.storage.put("webhook:paused", paused);
		await this.scheduleAlarm();
	}

	private async scheduleAlarm(): Promise<void> {
		const nextWebhook = (await this.webhookDeliveryPaused())
			? null
			: (this.db
					.select({ at: sql<number | null>`MIN(${webhookDeliveries.nextAttemptAt})` })
					.from(webhookDeliveries)
					.where(eq(webhookDeliveries.status, "pending"))
					.get()?.at ?? null);
		const nextPurge =
			this.db
				.select({ at: sql<number | null>`MIN(${deletedMailboxes.nextAttemptAt})` })
				.from(deletedMailboxes)
				.get()?.at ?? null;
		const nextBackup =
			this.db
				.select({ at: sql<number | null>`MIN(${mailboxBackups.createdAt})` })
				.from(mailboxBackups)
				.where(eq(mailboxBackups.status, "queued"))
				.get()?.at ?? null;
		const next = [nextWebhook, nextPurge, nextBackup].filter((t): t is number => t !== null && t !== undefined);
		if (!next.length) {
			await this.ctx.storage.deleteAlarm();
			return;
		}
		const at = Math.max(Math.min(...next), Date.now());
		if ((await this.ctx.storage.getAlarm()) !== at) await this.ctx.storage.setAlarm(at);
	}
}

/** What one attempt did, as the API and tests see it. */
export interface WebhookAttemptResult {
	deliveryId: string;
	ok: boolean;
	status: number | null;
	error: string | null;
	attempts: number;
	final: boolean;
	nextAttemptAt: number | null;
	endpointDisabled: boolean;
}

function settledAttempt(row: typeof webhookDeliveries.$inferSelect): WebhookAttemptResult {
	return {
		deliveryId: row.id,
		ok: row.status === "success",
		status: row.responseStatus,
		error: row.error,
		attempts: row.attempts,
		final: row.status !== "pending",
		nextAttemptAt: row.nextAttemptAt,
		endpointDisabled: false,
	};
}

function failedAttempt(deliveryId: string, error: string): WebhookAttemptResult {
	return {
		deliveryId,
		ok: false,
		status: null,
		error,
		attempts: 0,
		final: true,
		nextAttemptAt: null,
		endpointDisabled: false,
	};
}

/** Clamps stored or submitted settings to what the scheduler can honour. */
function normalizeBackupSettings(input: Partial<MailboxBackupSettings> | null): MailboxBackupSettings {
	const clamp = (value: unknown, min: number, max: number, fallback: number) => {
		const n = typeof value === "number" ? value : Number(value);
		return Number.isInteger(n) ? Math.min(max, Math.max(min, n)) : fallback;
	};
	return {
		enabled: typeof input?.enabled === "boolean" ? input.enabled : DEFAULT_MAILBOX_BACKUP_SETTINGS.enabled,
		hourUtc: clamp(input?.hourUtc, 0, 23, DEFAULT_MAILBOX_BACKUP_SETTINGS.hourUtc),
		keep: clamp(input?.keep, MAILBOX_BACKUP_KEEP_MIN, MAILBOX_BACKUP_KEEP_MAX, DEFAULT_MAILBOX_BACKUP_SETTINGS.keep),
	};
}

function toMailboxBackup(row: typeof mailboxBackups.$inferSelect): MailboxBackup {
	return {
		id: row.id,
		mailboxId: row.mailboxId,
		createdAt: row.createdAt,
		startedAt: row.startedAt,
		completedAt: row.completedAt,
		status: row.status,
		trigger: row.trigger,
		createdBy: row.createdBy,
		messageCount: row.messageCount,
		sizeBytes: row.sizeBytes,
		error: row.error,
	};
}

function toWebhookDelivery(row: typeof webhookDeliveries.$inferSelect): WebhookDelivery {
	return {
		id: row.id,
		endpointId: row.endpointId,
		eventId: row.eventId,
		type: row.type as WebhookEventType,
		status: row.status as WebhookDelivery["status"],
		attempts: row.attempts,
		nextAttemptAt: row.nextAttemptAt,
		responseStatus: row.responseStatus,
		error: row.error,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
	};
}

function toWebhookEndpoint(
	row: typeof webhookEndpoints.$inferSelect,
	lastDelivery: WebhookDeliverySummary | null,
): WebhookEndpoint {
	return {
		id: row.id,
		name: row.name,
		url: row.url,
		events: JSON.parse(row.events) as WebhookEventType[],
		mailboxIds: JSON.parse(row.mailboxIds) as string[],
		enabled: row.enabled,
		createdAt: row.createdAt,
		createdBy: row.createdBy,
		consecutiveFailures: row.consecutiveFailures,
		failingSince: row.failingSince,
		disabledAt: row.disabledAt,
		lastDelivery,
	};
}

export interface UserExtension {
	enabled: boolean;
	/** JSON, owned by the extension. */
	settings: string;
	/** Ciphertext, opened in the Worker; the directory never sees plaintext. */
	secret: string | null;
}

/** How a recipient address reached a mailbox, and the address it was delivered to. */
export interface ResolvedRecipient {
	mailbox: Mailbox;
	via: "mailbox" | "alias" | "catchall";
	/** The envelope address without any plus tag; a reply defaults its From to this. */
	deliveredTo: string;
}

function toMailbox(
	row: typeof mailboxes.$inferSelect,
	aliases: string[],
	aliasNames: Record<string, string> = {},
): Mailbox {
	return { ...row, aliases: [...aliases].sort(), aliasNames };
}

function toApiToken(row: typeof apiTokens.$inferSelect): ApiToken {
	return {
		id: row.id,
		name: row.name,
		email: row.userEmail,
		scopes: JSON.parse(row.scopes) as Scope[],
		mailboxIds: JSON.parse(row.mailboxIds) as string[],
		createdBy: row.createdBy,
		createdAt: row.createdAt,
		expiresAt: row.expiresAt,
		lastUsedAt: row.lastUsedAt,
		lastUsedIp: row.lastUsedIp,
		revokedAt: row.revokedAt,
	};
}

export type { Result };

export function getRegistry(env: Env): DurableObjectStub<RegistryDO> {
	const ns = env.REGISTRY as DurableObjectNamespace<RegistryDO>;
	return ns.get(ns.idFromName("global"));
}
