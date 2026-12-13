import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import type { Migration } from "../lib/migrate";

export const domains = sqliteTable("domains", {
	domain: text("domain").primaryKey(),
	createdAt: integer("created_at").notNull(),
	/** Where mail to an address with no mailbox or alias lands, or null to reject it. */
	catchAllMailboxId: text("catch_all_mailbox_id"),
});

export const mailboxes = sqliteTable("mailboxes", {
	// Stable ID, also used to address the mailbox's Durable Object, so the
	// address or display name can change without moving any data.
	id: text("id").primaryKey(),
	address: text("address").notNull().unique(),
	domain: text("domain")
		.notNull()
		.references(() => domains.domain),
	displayName: text("display_name").notNull(),
	createdAt: integer("created_at").notNull(),
});

/** An address that delivers to a mailbox without being a mailbox of its own. */
export const aliases = sqliteTable(
	"aliases",
	{
		address: text("address").primaryKey(),
		mailboxId: text("mailbox_id")
			.notNull()
			.references(() => mailboxes.id, { onDelete: "cascade" }),
		/** The display name messages from this address should carry; empty means the mailbox's name. */
		displayName: text("display_name"),
		createdAt: integer("created_at").notNull(),
	},
	(t) => [index("idx_aliases_mailbox").on(t.mailboxId)],
);

export const mailboxMembers = sqliteTable(
	"mailbox_members",
	{
		mailboxId: text("mailbox_id")
			.notNull()
			.references(() => mailboxes.id, { onDelete: "cascade" }),
		userEmail: text("user_email").notNull(),
		role: text("role", { enum: ["owner", "member", "viewer"] }).notNull(),
		createdAt: integer("created_at").notNull(),
	},
	(t) => [primaryKey({ columns: [t.mailboxId, t.userEmail] }), index("idx_members_user").on(t.userEmail)],
);

/** Each user's settings for each extension. `secret` is ciphertext (see lib/crypto.ts). */
export const userExtensions = sqliteTable(
	"user_extensions",
	{
		userEmail: text("user_email").notNull(),
		extensionId: text("extension_id").notNull(),
		enabled: integer("enabled", { mode: "boolean" }).notNull(),
		/** JSON. */
		settings: text("settings").notNull(),
		secret: text("secret"),
		updatedAt: integer("updated_at").notNull(),
	},
	(t) => [primaryKey({ columns: [t.userEmail, t.extensionId] })],
);

/** A browser that asked for new-mail notifications (Web Push), and for which mailboxes. */
export const pushSubscriptions = sqliteTable(
	"push_subscriptions",
	{
		endpoint: text("endpoint").primaryKey(),
		userEmail: text("user_email").notNull(),
		p256dh: text("p256dh").notNull(),
		auth: text("auth").notNull(),
		/** JSON array of mailbox IDs. Access is checked again before every notification. */
		mailboxIds: text("mailbox_ids").notNull(),
		/** JSON object of PushPreferences; an empty object means every event kind is on. */
		preferences: text("preferences").notNull().default("{}"),
		createdAt: integer("created_at").notNull(),
		updatedAt: integer("updated_at").notNull(),
	},
	(t) => [index("idx_push_user").on(t.userEmail)],
);

/**
 * Personal API tokens for scripts, agents and MCP clients. Only a SHA-256 hash of
 * the secret is stored; the token itself is shown once when it is created.
 */
export const apiTokens = sqliteTable(
	"api_tokens",
	{
		/** The middle part of `ttk_<id>_<secret>`. */
		id: text("id").primaryKey(),
		name: text("name").notNull(),
		userEmail: text("user_email").notNull(),
		/** JSON array of Scope. */
		scopes: text("scopes").notNull(),
		/** JSON array of mailbox IDs; empty means every mailbox the email can access. */
		mailboxIds: text("mailbox_ids").notNull(),
		secretHash: text("secret_hash").notNull(),
		createdBy: text("created_by").notNull(),
		createdAt: integer("created_at").notNull(),
		expiresAt: integer("expires_at"),
		lastUsedAt: integer("last_used_at"),
		lastUsedIp: text("last_used_ip"),
		revokedAt: integer("revoked_at"),
	},
	(t) => [index("idx_tokens_user").on(t.userEmail)],
);

/** Keys this install generates for itself (the VAPID key pair). */
export const serverKeys = sqliteTable("server_keys", {
	name: text("name").primaryKey(),
	/** JSON. */
	value: text("value").notNull(),
	createdAt: integer("created_at").notNull(),
});

/**
 * A person who may manage every domain, mailbox and member on this deployment.
 * `ADMIN_EMAILS` is the bootstrap and always stays an admin; rows here add more.
 */
export const admins = sqliteTable("admins", {
	email: text("email").primaryKey(),
	createdAt: integer("created_at").notNull(),
	createdBy: text("created_by").notNull(),
});

/**
 * The directory's short-lived map from an Email Service Message-ID to the
 * mailbox and internal message it belongs to. Provider delivery events name
 * only the provider's ID, so this map lets the Queue consumer find the ledger.
 */
export const providerMessages = sqliteTable(
	"provider_messages",
	{
		providerMessageId: text("provider_message_id").primaryKey(),
		mailboxId: text("mailbox_id").notNull(),
		messageId: text("message_id").notNull(),
		createdAt: integer("created_at").notNull(),
	},
	(t) => [index("idx_provider_messages_created").on(t.createdAt)],
);

/**
 * A destination for signed event webhooks. The signing secret is sealed with
 * `ENCRYPTION_KEY` under the endpoint's own ID, so a row copied to another
 * endpoint can't be opened.
 */
export const webhookEndpoints = sqliteTable("webhook_endpoints", {
	id: text("id").primaryKey(),
	name: text("name").notNull(),
	url: text("url").notNull(),
	/** JSON array of WebhookEventType. */
	events: text("events").notNull(),
	/** JSON array of mailbox IDs; empty means every mailbox. */
	mailboxIds: text("mailbox_ids").notNull(),
	/** Ciphertext from lib/crypto.ts. */
	secretSealed: text("secret_sealed").notNull(),
	enabled: integer("enabled", { mode: "boolean" }).notNull(),
	createdAt: integer("created_at").notNull(),
	createdBy: text("created_by").notNull(),
	consecutiveFailures: integer("consecutive_failures").notNull().default(0),
	failingSince: integer("failing_since"),
	disabledAt: integer("disabled_at"),
});

/** One event's journey to one endpoint, including retries and the exact body. */
export const webhookDeliveries = sqliteTable(
	"webhook_deliveries",
	{
		id: text("id").primaryKey(),
		endpointId: text("endpoint_id")
			.notNull()
			.references(() => webhookEndpoints.id, { onDelete: "cascade" }),
		eventId: text("event_id").notNull(),
		type: text("type").notNull(),
		/** The exact JSON body sent, so a retry sends the same bytes. */
		payload: text("payload").notNull(),
		status: text("status").notNull(),
		attempts: integer("attempts").notNull().default(0),
		nextAttemptAt: integer("next_attempt_at"),
		responseStatus: integer("response_status"),
		error: text("error"),
		createdAt: integer("created_at").notNull(),
		updatedAt: integer("updated_at").notNull(),
	},
	(t) => [
		index("idx_deliveries_endpoint").on(t.endpointId, t.createdAt),
		index("idx_deliveries_due").on(t.status, t.nextAttemptAt),
		// Fan-out is retried; one endpoint gets each event at most once.
		uniqueIndex("idx_deliveries_event").on(t.endpointId, t.eventId),
	],
);

/**
 * Small per-person switches that aren't extension settings. `key` is a short
 * name the server owns; the value is opaque text.
 */
export const userFlags = sqliteTable(
	"user_flags",
	{
		userEmail: text("user_email").notNull(),
		key: text("key").notNull(),
		value: text("value").notNull(),
		updatedAt: integer("updated_at").notNull(),
	},
	(t) => [primaryKey({ columns: [t.userEmail, t.key] })],
);

/** The last release the deployment saw, so a page load doesn't ask GitHub every time. */
export const updateCache = sqliteTable("update_cache", {
	id: integer("id").primaryKey(),
	/** JSON: the last check result. */
	payload: text("payload").notNull(),
	checkedAt: integer("checked_at").notNull(),
});

/**
 * A mailbox that has left the directory but still has mail to erase. The
 * registry alarm calls the mailbox's `purgeAll` until it succeeds, then drops
 * the row. Keeping the tombstone means a failed purge is retried rather than
 * silently leaving a deleted mailbox's mail and R2 objects behind.
 */
export const deletedMailboxes = sqliteTable(
	"deleted_mailboxes",
	{
		id: text("id").primaryKey(),
		deletedAt: integer("deleted_at").notNull(),
		attempts: integer("attempts").notNull().default(0),
		lastError: text("last_error"),
		nextAttemptAt: integer("next_attempt_at").notNull(),
	},
	(t) => [index("idx_deleted_mailboxes_due").on(t.nextAttemptAt)],
);

/**
 * What administrators and their tokens changed in the directory. Deliberately
 * append-only: an entry outlives the domain, mailbox or member it names, so the
 * log still explains a removal after the thing is gone.
 */
/** One open SSE stream. A short lease bounds concurrent streams per person. */
export const eventStreams = sqliteTable(
	"event_streams",
	{
		id: text("id").primaryKey(),
		userEmail: text("user_email").notNull(),
		createdAt: integer("created_at").notNull(),
		expiresAt: integer("expires_at").notNull(),
	},
	(t) => [index("idx_event_streams_user").on(t.userEmail)],
);

export const auditLog = sqliteTable(
	"audit_log",
	{
		id: text("id").primaryKey(),
		action: text("action").notNull(),
		actor: text("actor").notNull(),
		actorKind: text("actor_kind").notNull(),
		/** The API token's ID when a token made the change, not the person it acts for. */
		actorToken: text("actor_token"),
		/** What changed: a domain, mailbox ID, alias address, token ID, and so on. */
		target: text("target").notNull(),
		/** JSON, with small non-secret facts such as a role or a catch-all target. */
		detail: text("detail"),
		/** Which budget this row is pruned from: refusals, activity, then directory. */
		category: text("category").notNull().default("directory"),
		createdAt: integer("created_at").notNull(),
	},
	(t) => [index("idx_audit_created").on(t.createdAt)],
);

/**
 * A point-in-time snapshot of one mailbox. The directory owns the queue and the
 * record; the mailbox Durable Object writes the two R2 objects (an mbox and a
 * manifest) when the registry alarm asks it to.
 */
export const mailboxBackups = sqliteTable(
	"mailbox_backups",
	{
		id: text("id").primaryKey(),
		mailboxId: text("mailbox_id").notNull(),
		createdAt: integer("created_at").notNull(),
		startedAt: integer("started_at"),
		completedAt: integer("completed_at"),
		status: text("status", { enum: ["queued", "running", "done", "failed"] }).notNull(),
		trigger: text("trigger", { enum: ["manual", "scheduled"] }).notNull(),
		createdBy: text("created_by").notNull(),
		messageCount: integer("message_count").notNull().default(0),
		sizeBytes: integer("size_bytes").notNull().default(0),
		error: text("error"),
	},
	(t) => [index("idx_mailbox_backups_mailbox").on(t.mailboxId, t.createdAt), index("idx_mailbox_backups_status").on(t.status)],
);

/**
 * Inbound messages accepted from Email Routing that are not filed yet: pending
 * while the repair queue retries, failed once it gave up. The queue carries the
 * work; this table is what the admin page lists, replays and discards.
 */
export const inboundRepairs = sqliteTable(
	"inbound_repairs",
	{
		id: text("id").primaryKey(),
		mailboxId: text("mailbox_id").notNull(),
		job: text("job").notNull(),
		status: text("status", { enum: ["pending", "failed"] }).notNull(),
		error: text("error"),
		size: integer("size").notNull(),
		receivedAt: integer("received_at").notNull(),
		updatedAt: integer("updated_at").notNull(),
	},
	(t) => [index("idx_inbound_repairs_status").on(t.status, t.updatedAt)],
);

export const REGISTRY_MIGRATIONS: readonly Migration[] = [
	{
		version: 1,
		name: "init",
		sql: `
			CREATE TABLE domains (
				domain TEXT PRIMARY KEY,
				created_at INTEGER NOT NULL
			);
			CREATE TABLE mailboxes (
				id TEXT PRIMARY KEY,
				address TEXT NOT NULL UNIQUE,
				domain TEXT NOT NULL REFERENCES domains(domain),
				display_name TEXT NOT NULL,
				created_at INTEGER NOT NULL
			);
			CREATE INDEX idx_mailboxes_domain ON mailboxes(domain);
			CREATE TABLE mailbox_members (
				mailbox_id TEXT NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
				user_email TEXT NOT NULL,
				role TEXT NOT NULL CHECK (role IN ('owner', 'member')),
				created_at INTEGER NOT NULL,
				PRIMARY KEY (mailbox_id, user_email)
			);
			CREATE INDEX idx_members_user ON mailbox_members(user_email);
		`,
	},
	{
		version: 2,
		name: "user extensions",
		sql: `
			CREATE TABLE user_extensions (
				user_email TEXT NOT NULL,
				extension_id TEXT NOT NULL,
				enabled INTEGER NOT NULL,
				settings TEXT NOT NULL,
				secret TEXT,
				updated_at INTEGER NOT NULL,
				PRIMARY KEY (user_email, extension_id)
			) WITHOUT ROWID;
		`,
	},
	{
		version: 3,
		name: "push notifications",
		sql: `
			CREATE TABLE push_subscriptions (
				endpoint TEXT PRIMARY KEY,
				user_email TEXT NOT NULL,
				p256dh TEXT NOT NULL,
				auth TEXT NOT NULL,
				mailbox_ids TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			);
			CREATE INDEX idx_push_user ON push_subscriptions(user_email);
			CREATE TABLE server_keys (
				name TEXT PRIMARY KEY,
				value TEXT NOT NULL,
				created_at INTEGER NOT NULL
			);
		`,
	},
	{
		version: 4,
		name: "read-only delegates",
		// SQLite can't alter a CHECK constraint, so rebuild the table with "viewer" allowed.
		sql: `
			CREATE TABLE mailbox_members_new (
				mailbox_id TEXT NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
				user_email TEXT NOT NULL,
				role TEXT NOT NULL CHECK (role IN ('owner', 'member', 'viewer')),
				created_at INTEGER NOT NULL,
				PRIMARY KEY (mailbox_id, user_email)
			);
			INSERT INTO mailbox_members_new (mailbox_id, user_email, role, created_at)
				SELECT mailbox_id, user_email, role, created_at FROM mailbox_members;
			DROP TABLE mailbox_members;
			ALTER TABLE mailbox_members_new RENAME TO mailbox_members;
			CREATE INDEX idx_members_user ON mailbox_members(user_email);
		`,
	},
	{
		version: 5,
		name: "api tokens",
		sql: `
			CREATE TABLE api_tokens (
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL,
				user_email TEXT NOT NULL,
				scopes TEXT NOT NULL,
				mailbox_ids TEXT NOT NULL,
				secret_hash TEXT NOT NULL,
				created_by TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				expires_at INTEGER,
				last_used_at INTEGER,
				last_used_ip TEXT,
				revoked_at INTEGER
			);
			CREATE INDEX idx_tokens_user ON api_tokens(user_email);
		`,
	},
	{
		version: 6,
		name: "webhooks",
		sql: `
			-- An admin's endpoint for signed event webhooks. The signing secret is
			-- sealed with ENCRYPTION_KEY under this row's ID (see lib/crypto.ts).
			CREATE TABLE webhook_endpoints (
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL,
				url TEXT NOT NULL,
				events TEXT NOT NULL,
				mailbox_ids TEXT NOT NULL,
				secret_sealed TEXT NOT NULL,
				enabled INTEGER NOT NULL,
				created_at INTEGER NOT NULL,
				created_by TEXT NOT NULL,
				consecutive_failures INTEGER NOT NULL DEFAULT 0,
				failing_since INTEGER,
				disabled_at INTEGER
			);

			-- One event's delivery to one endpoint, with the exact body so retries
			-- send the same bytes. The unique pair makes fan-out idempotent.
			CREATE TABLE webhook_deliveries (
				id TEXT PRIMARY KEY,
				endpoint_id TEXT NOT NULL REFERENCES webhook_endpoints(id) ON DELETE CASCADE,
				event_id TEXT NOT NULL,
				type TEXT NOT NULL,
				payload TEXT NOT NULL,
				status TEXT NOT NULL,
				attempts INTEGER NOT NULL DEFAULT 0,
				next_attempt_at INTEGER,
				response_status INTEGER,
				error TEXT,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			);
			CREATE INDEX idx_deliveries_endpoint ON webhook_deliveries(endpoint_id, created_at);
			CREATE INDEX idx_deliveries_due ON webhook_deliveries(status, next_attempt_at);
			CREATE UNIQUE INDEX idx_deliveries_event ON webhook_deliveries(endpoint_id, event_id);
		`,
	},
	{
		version: 7,
		name: "aliases and catch-all",
		sql: `
			-- Extra addresses on a served domain that deliver to a mailbox.
			CREATE TABLE aliases (
				address TEXT PRIMARY KEY,
				mailbox_id TEXT NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
				created_at INTEGER NOT NULL
			);
			CREATE INDEX idx_aliases_mailbox ON aliases(mailbox_id);

			-- Where mail to an unknown address on this domain goes; NULL rejects it.
			ALTER TABLE domains ADD COLUMN catch_all_mailbox_id TEXT REFERENCES mailboxes(id);
		`,
	},
	{
		version: 8,
		name: "update check",
		sql: `
			-- Per-person switches, e.g. which release they have already opened Advanced for.
			CREATE TABLE user_flags (
				user_email TEXT NOT NULL,
				key TEXT NOT NULL,
				value TEXT NOT NULL,
				updated_at INTEGER NOT NULL,
				PRIMARY KEY (user_email, key)
			) WITHOUT ROWID;

			-- The last GitHub release check, shared by everyone on this deployment.
			CREATE TABLE update_cache (
				id INTEGER PRIMARY KEY,
				payload TEXT NOT NULL,
				checked_at INTEGER NOT NULL
			);
		`,
	},
	{
		version: 9,
		name: "deleted mailboxes",
		sql: `
			-- A mailbox removed from the directory whose mail is still being erased.
			-- The registry alarm retries until the mailbox Durable Object is empty.
			CREATE TABLE deleted_mailboxes (
				id TEXT PRIMARY KEY,
				deleted_at INTEGER NOT NULL,
				attempts INTEGER NOT NULL DEFAULT 0,
				last_error TEXT,
				next_attempt_at INTEGER NOT NULL
			);
			CREATE INDEX idx_deleted_mailboxes_due ON deleted_mailboxes(next_attempt_at);
		`,
	},
	{
		version: 10,
		name: "audit log",
		sql: `
			-- Who changed what in the directory. Rows are never updated or deleted
			-- by hand; the registry prunes the oldest beyond a fixed cap.
			CREATE TABLE audit_log (
				id TEXT PRIMARY KEY,
				action TEXT NOT NULL,
				actor TEXT NOT NULL,
				actor_kind TEXT NOT NULL,
				actor_token TEXT,
				target TEXT NOT NULL,
				detail TEXT,
				created_at INTEGER NOT NULL
			);
			CREATE INDEX idx_audit_created ON audit_log(created_at);
		`,
	},
	{
		version: 11,
		name: "alias display names",
		sql: `
			-- An alias can send under its own name; empty means the mailbox's name.
			ALTER TABLE aliases ADD COLUMN display_name TEXT;
		`,
	},
	{
		version: 12,
		name: "mailbox backups",
		sql: `
			-- Scheduled and manual point-in-time snapshots. The two objects (a
			-- manifest and an mbox) live in R2 under backups/<mailbox>/<id>/.
			CREATE TABLE mailbox_backups (
				id TEXT PRIMARY KEY,
				mailbox_id TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				started_at INTEGER,
				completed_at INTEGER,
				status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'done', 'failed')),
				trigger TEXT NOT NULL CHECK (trigger IN ('manual', 'scheduled')),
				created_by TEXT NOT NULL,
				message_count INTEGER NOT NULL DEFAULT 0,
				size_bytes INTEGER NOT NULL DEFAULT 0,
				error TEXT
			);
			CREATE INDEX idx_mailbox_backups_mailbox ON mailbox_backups(mailbox_id, created_at);
			CREATE INDEX idx_mailbox_backups_status ON mailbox_backups(status);
		`,
	},
	{
		version: 13,
		name: "provider delivery messages",
		sql: `
			-- Provider delivery events name only the Email Service Message-ID. This
			-- map turns that into the mailbox and internal message. Rows are pruned
			-- after the provider's event window has passed.
			CREATE TABLE provider_messages (
				provider_message_id TEXT PRIMARY KEY,
				mailbox_id TEXT NOT NULL,
				message_id TEXT NOT NULL,
				created_at INTEGER NOT NULL
			);
			CREATE INDEX idx_provider_messages_created ON provider_messages(created_at);
		`,
	},
	{
		version: 14,
		name: "directory admins",
		sql: `
			-- Extra administrators beyond ADMIN_EMAILS. The environment list is the
			-- bootstrap and cannot be revoked here.
			CREATE TABLE admins (
				email TEXT PRIMARY KEY,
				created_at INTEGER NOT NULL,
				created_by TEXT NOT NULL
			);
		`,
	},
	{
		version: 15,
		name: "notification preferences",
		sql: `
			-- Which event kinds this browser wants. An empty object means all are on,
			-- so subscriptions written before this migration keep working.
			ALTER TABLE push_subscriptions ADD COLUMN preferences TEXT NOT NULL DEFAULT '{}';
		`,
	},
	{
		version: 16,
		name: "audit row categories",
		sql: `
			-- Refusals, member activity and directory changes share the log but not
			-- one budget: pruning drops refusals first and directory changes last.
			ALTER TABLE audit_log ADD COLUMN category TEXT NOT NULL DEFAULT 'directory';
			CREATE INDEX idx_audit_category_created ON audit_log(category, created_at);
		`,
	},
	{
		version: 17,
		name: "event stream leases",
		sql: `
			-- One row per open event stream. A caller holds at most a few, and a
			-- stream that never releases its row expires on its own.
			CREATE TABLE event_streams (
				id TEXT PRIMARY KEY,
				user_email TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				expires_at INTEGER NOT NULL
			);
			CREATE INDEX idx_event_streams_user ON event_streams(user_email);
		`,
	},
	{
		version: 18,
		name: "inbound repairs",
		sql: `
			-- Accepted inbound mail the repair queue has not filed yet. The raw
			-- message stays in R2 until the row is resolved or discarded.
			CREATE TABLE inbound_repairs (
				id TEXT PRIMARY KEY,
				mailbox_id TEXT NOT NULL,
				job TEXT NOT NULL,
				status TEXT NOT NULL CHECK (status IN ('pending', 'failed')),
				error TEXT,
				size INTEGER NOT NULL,
				received_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			);
			CREATE INDEX idx_inbound_repairs_status ON inbound_repairs(status, updated_at);
		`,
	},
];
