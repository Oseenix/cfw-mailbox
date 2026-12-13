/** Request/response shapes for the HTTP API, shared by the Worker and the browser. */

import type { DeliveryStatus, DeliverySummary } from "./delivery";
import type { WebhookEventType } from "./webhooks";

export type { DeliveryEvent, DeliveryStatus, DeliverySummary, MessageDelivery } from "./delivery";

/**
 * `owner` and `member` can read and change the mailbox. `viewer` is a
 * read-only delegate: it can open and search mail, and use the read-only AI
 * assistant, but cannot send, change labels, or edit mailbox settings.
 */
export type MailboxRole = "owner" | "member" | "viewer";

export interface Mailbox {
	id: string;
	address: string;
	domain: string;
	displayName: string;
	createdAt: number;
	/**
	 * Extra addresses that deliver to this mailbox, sorted. An alias is on a
	 * domain this deployment serves and is not a mailbox's own address.
	 */
	aliases: string[];
	/** Display names for those aliases, keyed by address; absent means the mailbox's own name. */
	aliasNames?: Record<string, string>;
}

/** An address that delivers to a mailbox without being a mailbox of its own. */
export interface Alias {
	address: string;
	mailboxId: string;
	/** The name messages from this alias use; empty means the mailbox's display name. */
	displayName: string;
}

export interface MailboxAccess extends Mailbox {
	role: MailboxRole;
	/** New messages from this mailbox start with Open Tracking on (the server's domain rule). */
	trackingByDefault?: boolean;
}

export interface Me {
	email: string;
	isAdmin: boolean;
	/** Mailboxes this user may open, sorted by domain then address. */
	mailboxes: MailboxAccess[];
}

/** What Advanced → Update shows. A failed check still reports the running version. */
export interface UpdateInfo {
	current: string;
	latest: string | null;
	releaseUrl: string | null;
	publishedAt: number | null;
	/** `latest` is a later release than `current`. */
	available: boolean;
	/** The release is marked as a security or mail-loss advisory. */
	advisory: boolean;
	/** A plain-text summary of the release notes, for the panel. */
	notes: string | null;
	/** The newest release this person has already opened Advanced for. */
	seen: string | null;
	checkedAt: number;
	/** False when the check is off or GitHub couldn't be reached; "no release yet" counts as a good check. */
	ok: boolean;
	error?: string;
	/** When this build was deployed, if the platform reports it. */
	deployedAt: string | null;
}

export interface Domain {
	domain: string;
	createdAt: number;
	/** Mailbox that receives mail to an address on this domain with no mailbox or alias. */
	catchAllMailboxId: string | null;
}

/** A change made in the directory, for administrators to look back on. */
export const AUDIT_ACTIONS = [
	"domain.added",
	"domain.removed",
	"domain.catch_all",
	"mailbox.created",
	"mailbox.deleted",
	"mailbox.renamed",
	"mailbox.settings",
	"mailbox.retention",
	"mailbox.restored",
	"alias.created",
	"alias.removed",
	"alias.renamed",
	"member.added",
	"member.removed",
	"token.created",
	"token.revoked",
	"webhook.created",
	"webhook.updated",
	"webhook.removed",
	"webhook.secret_rotated",
	"webhook.tested",
	"webhook.delivery_retried",
	"inbound.replayed",
	"inbound.discarded",
	"backup.created",
	"backup.settings",
	"backup.deleted",
	"backup.downloaded",
	"backup.restored",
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
	"admin.denied",
	"admin.failed",
	"admin.granted",
	"admin.revoked",
	"events.subscribed",
	"events.unsubscribed",
] as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[number];

export interface AuditEntry {
	id: string;
	action: AuditAction;
	/** The signed-in person, or the person an API token acts for. */
	actor: string;
	actorKind: "user" | "token" | "machine";
	/** The token's ID when `actorKind` is "token". */
	actorToken: string | null;
	/** A domain, mailbox ID, alias address or other thing the action named. */
	target: string;
	/** Small, non-secret facts about the change (a role, a catch-all mailbox ID…). */
	detail: Record<string, unknown> | null;
	createdAt: number;
}

/** One readiness check shown on the admin page for a domain. */export interface DomainCheck {
	id: "mailboxes" | "receiving" | "sending" | "catch_all" | "aliases";
	label: string;
	state: "ok" | "warn" | "info";
	detail: string;
}

/** What the directory knows about a domain's setup, without calling any outside service. */
export interface DomainHealth {
	domain: string;
	mailboxCount: number;
	aliasCount: number;
	/** Newest inbound mail seen in any mailbox on the domain (ms since epoch), if any. */
	lastReceivedAt: number | null;
	/** Newest message sent from any mailbox on the domain (ms since epoch), if any. */
	lastSentAt: number | null;
	checks: DomainCheck[];
}

/** One readiness check shown in the admin Operations section. */
export interface AdminHealthCheck {
	name: string;
	ok: boolean;
	detail: string;
}

/** GET /api/admin/health */
export interface AdminHealth {
	ok: boolean;
	version: string;
	checks: AdminHealthCheck[];
}

/** One row of the first-run checklist on the admin page. */
export type SetupState = "done" | "todo" | "info" | "warn";

export interface SetupCheck {
	/** Stable key for the UI. */
	id: string;
	title: string;
	/** A short sentence that explains the state. */
	detail: string;
	state: SetupState;
	/** A relative app link, when there is a place to fix it. */
	href: string | null;
}

/** GET /api/admin/setup: what is ready and what still needs the operator. */
export interface SetupStatus {
	checks: SetupCheck[];
	/** Checks in `done` or `info`; `warn` and `todo` still need attention. */
	done: number;
	total: number;
}

/**
 * A directory backup: the configuration that makes mailboxes exist, not the
 * mail itself (export a mailbox as mbox), personal tokens or personal settings.
 * Webhook secrets stay sealed; they can only be used with the same
 * ENCRYPTION_KEY.
 */
export const BACKUP_FORMAT = "cfw-mailbox-backup";

export interface BackupWebhook {
	id: string;
	name: string;
	url: string;
	events: string[];
	mailboxIds: string[];
	secretSealed: string;
	enabled: boolean;
	createdAt: number;
	createdBy: string;
}

export interface BackupData {
	format: typeof BACKUP_FORMAT;
	version: 1;
	exportedAt: number;
	domains: Domain[];
	/** IDs are preserved so a restore reconnects to any surviving mailbox data. */
	mailboxes: (Omit<Mailbox, "aliases" | "aliasNames">)[];
	aliases: {
		address: string;
		mailboxId: string;
		displayName: string;
		createdAt: number;
	}[];
	members: Member[];
	webhooks: BackupWebhook[];
}

export interface RestoreSummary {
	domains: number;
	mailboxes: number;
	aliases: number;
	members: number;
	webhooks: number;
	/** Entries already present, invalid, or undecryptable and therefore left alone. */
	skipped: number;
}

export interface RestoreResult {
	dryRun: boolean;
	summary: RestoreSummary;
}

// ---- Mailbox backups ---------------------------------------------------------

/**
 * A mailbox snapshot: the messages as one mbox file (their labels ride along in
 * `X-Mailbox-Labels`) plus this manifest. It is self-contained, so a snapshot
 * restores even after the mailbox's rows or R2 objects are gone.
 */
export const MAILBOX_BACKUP_FORMAT = "cfw-mailbox-backup-mailbox";

export interface MailboxBackupLabel {
	/** The old label ID, so filter actions can be remapped to the new one. */
	id: string;
	name: string;
	color: string | null;
}

export interface MailboxBackupManifest {
	format: typeof MAILBOX_BACKUP_FORMAT;
	version: 1;
	backupId: string;
	mailbox: { id: string; address: string; displayName: string; domain: string };
	createdAt: number;
	/** Messages written to the mbox. */
	messages: number;
	settings: MailboxSettings;
	/** User labels only; system labels are fixed. */
	labels: MailboxBackupLabel[];
	filters: MailFilter[];
	blockedSenders: BlockedSender[];
	contacts: SavedContactInput[];
	/** Mailing lists, when the backup was made by a version that has them. */
	groups?: ContactGroupInput[];
	/** Per-user signatures and From lines, when the backup was made by 1.0 or later. */
	userIdentities?: {
		email: string;
		signature: string;
		defaultFrom: string | null;
		aliasIdentities: Record<string, AliasIdentity>;
	}[];
}

export type MailboxBackupStatus = "queued" | "running" | "done" | "failed";
export type MailboxBackupTrigger = "manual" | "scheduled";

/** Deployment-wide snapshot schedule, configured in Advanced → Backups. */
export interface MailboxBackupSettings {
	/** Off stops automatic snapshots; Back up now still works. */
	enabled: boolean;
	/** UTC hour, 0–23. Snapshots run at the top of that hour. */
	hourUtc: number;
	/** Successful snapshots kept per mailbox. */
	keep: number;
}

export const MAILBOX_BACKUP_KEEP_MIN = 1;
export const MAILBOX_BACKUP_KEEP_MAX = 90;

export const DEFAULT_MAILBOX_BACKUP_SETTINGS: MailboxBackupSettings = {
	enabled: true,
	hourUtc: 3,
	keep: 14,
};

/** One point-in-time snapshot of a mailbox, kept in R2 and listed in the directory. */
export interface MailboxBackup {
	id: string;
	mailboxId: string;
	createdAt: number;
	startedAt: number | null;
	completedAt: number | null;
	status: MailboxBackupStatus;
	trigger: MailboxBackupTrigger;
	/** The administrator who asked, or "schedule" for an automatic snapshot. */
	createdBy: string;
	messageCount: number;
	sizeBytes: number;
	error: string | null;
}

/** POST /api/admin/mailboxes/:id/backups */
export interface StartMailboxBackupResponse {
	backup: MailboxBackup;
}

/** POST /api/admin/mailboxes/:id/backups/:backupId/restore */
export interface RestoreMailboxRequest {
	/** Restore settings, labels, filters, blocked senders and contacts too (default true). */
	metadata?: boolean;
}

// ---- Operations --------------------------------------------------------------

/** A send that is waiting, or whose last automatic attempt failed. */
export interface OutboxSendSummary {
	id: string;
	threadId: string;
	subject: string;
	error: string | null;
	/** When the next attempt is due, or null when it is not in the Outbox. */
	scheduledFor: number | null;
	createdAt: number;
}

/** The bounded queue view one mailbox Durable Object reports. */
export interface MailboxJobSummary {
	imports: {
		running: number;
		failed: number;
		/** The newest failed or running jobs, capped by the mailbox. */
		rows: ImportJob[];
	};
	outbox: {
		queued: number;
		failed: number;
		/** The newest sends whose last attempt failed, capped by the mailbox. */
		rows: OutboxSendSummary[];
	};
}

/** Jobs in one mailbox, for the admin Operations section. */
export interface MailboxImportJobs {
	mailboxId: string;
	address: string;
	running: number;
	failed: number;
	rows: ImportJob[];
}

/** Outbox sends in one mailbox, for the admin Operations section. */
export interface MailboxOutboxJobs {
	mailboxId: string;
	address: string;
	queued: number;
	failed: number;
	rows: OutboxSendSummary[];
}

/** One failed webhook delivery, with the endpoint that owns it. */
export interface AdminWebhookFailure {
	id: string;
	endpointId: string;
	/** The endpoint's current name, or a fallback when it was deleted. */
	endpointName: string;
	type: WebhookEventType;
	attempts: number;
	responseStatus: number | null;
	error: string | null;
	updatedAt: number;
}

/** An accepted inbound message the repair queue gave up on. */
export interface AdminInboundRepair {
	id: string;
	mailboxId: string;
	/** The mailbox's current address, or null when it was deleted. */
	address: string | null;
	error: string;
	size: number;
	receivedAt: number;
	updatedAt: number;
}

/** POST /api/admin/inbound/:id/replay: what filing the message again did. */
export interface InboundReplayResult {
	status: "stored" | "duplicate" | "retry" | "lost";
	error: string | null;
}

/** GET /api/admin/jobs: a bounded view of background work and failures. */
export interface AdminJobs {
	/** Pending repairs are only in the queue; see its backlog in the Cloudflare dashboard. */
	inbound: {
		failed: number;
		rows: AdminInboundRepair[];
	};
	backups: {
		counts: { queued: number; running: number; failed: number };
		failed: MailboxBackup[];
	};
	imports: {
		/** Totals across the mailboxes that were checked (at most the scan cap). */
		running: number;
		failed: number;
		mailboxes: MailboxImportJobs[];
		/** True when more mailboxes exist than the bounded scan checked. */
		truncated: boolean;
	};
	webhooks: {
		counts: { pending: number; failed: number };
		failed: AdminWebhookFailure[];
	};
	outbox: {
		queued: number;
		failed: number;
		mailboxes: MailboxOutboxJobs[];
		/** True when more mailboxes exist than the bounded scan checked. */
		truncated: boolean;
	};
}

/** Automated Email Sending event subscription setup, from Advanced → Delivery events. */
export type EmailEventSubscriptionStatus = "created" | "updated" | "unchanged" | "error";

export interface EmailEventSubscriptionResult {
	domain: string;
	status: EmailEventSubscriptionStatus;
	/** A short, non-secret reason when the status is `error`. */
	detail: string;
}

export interface EmailEventSetupStatus {
	/** The token and account ID are both configured. */
	configured: boolean;
	tokenConfigured: boolean;
	accountConfigured: boolean;
	queueName: string;
	queueFound: boolean;
	subscriptions: { id: string; domain: string; enabled: boolean }[];
	error: string | null;
}

export interface Member {
	mailboxId: string;
	userEmail: string;
	role: MailboxRole;
	createdAt: number;
}

/** One person the directory knows about, for the admin user list. */
export interface DirectoryUser {
	email: string;
	isAdmin: boolean;
	/** An `ADMIN_EMAILS` entry; deployment configuration, not revocable in the app. */
	bootstrapAdmin: boolean;
	mailboxes: { id: string; address: string; displayName: string; role: MailboxRole }[];
	/** Active (not revoked) API tokens. */
	tokenCount: number;
	lastTokenUsedAt: number | null;
}

export interface DirectoryUsers {
	users: DirectoryUser[];
}

export interface ApiError {
	error: string;
}

// ---- Mail ----------------------------------------------------------------

export interface EmailAddress {
	name: string;
	address: string;
}

export interface Label {
	id: string;
	name: string;
	type: "system" | "user";
	color: string | null;
	/** Threads carrying this label. */
	total: number;
	/** Of those, threads with at least one unread message. */
	unread: number;
	/** Threads carrying this label or one nested under it; used by the sidebar tree. */
	rollupTotal?: number;
	rollupUnread?: number;
}

export interface ThreadSummary {
	id: string;
	subject: string;
	snippet: string;
	/** Distinct senders, oldest first. */
	participants: EmailAddress[];
	messageCount: number;
	hasAttachments: boolean;
	/** When the newest message arrived (ms since epoch). Threads sort by this. */
	lastMessageAt: number;
	labelIds: string[];
	unread: boolean;
	/** When a snoozed conversation comes back to the inbox (ms since epoch). */
	snoozedUntil: number | null;
	/** When the message in this conversation is due to go out, if it was scheduled (ms since epoch). */
	scheduledFor: number | null;
	/**
	 * The delivery state of the conversation's newest sent message (only meaningful in
	 * Sent; other folders can still carry it harmlessly).
	 */
	deliveryStatus: DeliveryStatus | null;
	/** A sent message in this conversation has been opened. */
	opened: boolean;
	/** A tracked link in a sent message has been followed. */
	clicked: boolean;
	/** The member this conversation belongs to, or null when nobody has taken it. */
	assignedTo: string | null;
}

export interface ThreadPage {
	threads: ThreadSummary[];
	/** Pass back as `cursor` to get the next page; null on the last page. */
	nextCursor: string | null;
}

/** A conversation in the cross-mailbox view, with the mailbox it belongs to. */
export interface UnifiedThread extends ThreadSummary {
	mailboxId: string;
	mailboxAddress: string;
	mailboxDisplayName: string;
}

export interface UnifiedThreadPage {
	threads: UnifiedThread[];
	nextCursor: string | null;
}

export interface AttachmentInfo {
	id: string;
	filename: string;
	mimeType: string;
	size: number;
	/** Content-ID without angle brackets, for `cid:` references in the HTML body. */
	contentId: string | null;
	disposition: "attachment" | "inline";
}

export interface AuthResults {
	spf: string | null;
	dkim: string | null;
	dmarc: string | null;
}

/** Open-tracking stats for a sent message. Timestamps are null until the first fetch. */
export interface OpenTracking {
	opens: number;
	firstOpenedAt: number | null;
	lastOpenedAt: number | null;
}

/** Why the mailbox thinks a message may be spam. Shown as a warning above the body. */
export interface SpamSignals {
	/** The sender is on the mailbox's blocked list. */
	blocked: boolean;
	/** SPF, DKIM or DMARC did not authenticate the sender. */
	authentication: boolean;
	/** Human-readable details, e.g. "DMARC failed". */
	reasons: string[];
}

/** A sender the mailbox has blocked (an address, or every address on a domain). */
export interface BlockedSender {
	id: string;
	kind: "address" | "domain";
	value: string;
	createdAt: number;
}

/** One first-time sender waiting in the Screener, with their screened mail summarised. */
export interface ScreenerSender {
	/** The sender's address (lower-cased). */
	sender: string;
	/** The newest display name the sender used, or "". */
	name: string;
	/** Screened messages from this sender. */
	count: number;
	latestSubject: string;
	/** When their newest screened message arrived (ms since epoch). */
	latestAt: number;
	/** When their oldest screened message arrived (ms since epoch). */
	firstAt: number;
	hasAttachments: boolean;
}

/** What the Screener does with a sender. */
export type ScreenerAction = "allow" | "block";

/** POST /api/mailboxes/:id/screener/:sender */
export interface ScreenerActionRequest {
	action: ScreenerAction;
}

/** How many messages the decision moved out of the Screener. */
export interface ScreenerActionResult {
	moved: number;
}

export interface MessageDetail {
	id: string;
	threadId: string;
	messageId: string | null;
	from: EmailAddress;
	to: EmailAddress[];
	cc: EmailAddress[];
	bcc: EmailAddress[];
	replyTo: EmailAddress[];
	subject: string;
	snippet: string;
	sentAt: number;
	receivedAt: number;
	text: string | null;
	/** Unsanitised. The browser must sanitise it and render it in a sandboxed iframe. */
	html: string | null;
	labelIds: string[];
	attachments: AttachmentInfo[];
	authResults: AuthResults | null;
	/** Why this message may be spam (blocked sender, failed authentication), or null. */
	spamSignals: SpamSignals | null;
	/** Non-null when the message was queued for a tracked send and not cancelled. */
	openTracking: OpenTracking | null;
	/** The delivery ledger's summary for a sent message; null for received mail. */
	delivery: DeliverySummary | null;
	/** The envelope recipient this message was delivered to, without a plus tag. Received mail only. */
	deliveredTo?: string | null;
	/** Whether "Show original" is available (sent mail has no stored raw copy). */
	hasRaw: boolean;
}

export interface ThreadDetail {
	thread: ThreadSummary;
	/** Oldest first; the newest page of a very long conversation. */
	messages: MessageDetail[];
	/** Pass as `?before=` to load the messages older than this page; null when there are none. */
	earlierCursor: string | null;
	/** Internal notes, oldest first. Visible to everyone who can open the mailbox. */
	notes: ThreadNote[];
}

/** A note the mailbox's people keep on a conversation; not mail, and never exported as one. */
export interface ThreadNote {
	id: string;
	threadId: string;
	/** The address of the person who wrote it. */
	author: string;
	body: string;
	/** Members mentioned with @ in the body; they were notified when it was added. */
	mentions: string[];
	createdAt: number;
}

/** POST /api/mailboxes/:id/threads/:threadId/assign */
export interface AssignThreadRequest {
	/** A member's address, or null to unassign. */
	to: string | null;
}

export interface AssignThreadResult {
	threadId: string;
	assignedTo: string | null;
}

/** Sent over /api/mailboxes/:id/events when something in the mailbox changes. */
export type MailboxEvent =
	| { type: "threads.changed"; threadIds: string[] }
	/** Someone assigned a conversation; the UI tells the assignee. */
	| { type: "thread.assigned"; threadId: string; subject: string; to: string; by: string }
	/** A note mentioned people; the UI tells them without sending the note text. */
	| { type: "thread.mentioned"; threadId: string; subject: string; to: string[]; by: string }
	/** A queued message couldn't be sent; it's back in Drafts with `error`. */
	| { type: "send.failed"; draftId: string; threadId: string; subject: string; error: string };

// ---- Actions ---------------------------------------------------------------

/** Pseudo-label for "All Mail": every thread except Spam and Trash. */
export const ALL_MAIL = "ALL";

/** Pseudo-label for "Assigned to me", resolved with the signed-in person's address. */
export const ASSIGNED_MAIL = "ASSIGNED";

/** Longest internal note, in characters. Kept in step with the API's validation. */
export const THREAD_NOTE_MAX_LENGTH = 4000;
/** Most notes one conversation can carry; the oldest must be deleted to add more. */
export const THREAD_NOTES_MAX = 200;
/** Most people one note can mention; past this a note is a broadcast, not a mention. */
export const THREAD_MENTIONS_MAX = 20;

/** Labels the server manages itself; they can't be added or removed by hand. */
export const MANAGED_LABELS = ["SENT", "DRAFT", "OUTBOX", "SNOOZED"] as const;

export interface ModifyThreadsRequest {
	threadIds: string[];
	addLabelIds?: string[];
	removeLabelIds?: string[];
}

/** The labels actually added to / removed from one message. Inverting these undoes an action exactly. */
export interface MessageLabelChange {
	messageId: string;
	addLabelIds: string[];
	removeLabelIds: string[];
}

export interface ModifyMessagesRequest {
	changes: MessageLabelChange[];
}

export interface ModifyResult {
	changes: MessageLabelChange[];
	threadIds: string[];
}

export interface DeleteThreadsRequest {
	threadIds: string[];
}

export interface LabelInput {
	name: string;
	color?: string | null;
}

/** Undo for a ModifyResult: the same changes, reversed. */
export function invertChanges(changes: MessageLabelChange[]): MessageLabelChange[] {
	return changes.map((c) => ({ messageId: c.messageId, addLabelIds: c.removeLabelIds, removeLabelIds: c.addLabelIds }));
}

// ---- Writing -----------------------------------------------------------------

/** Fields the composer edits. `html` is the whole body, including any quoted reply. */
export interface DraftFields {
	to: EmailAddress[];
	cc: EmailAddress[];
	bcc: EmailAddress[];
	subject: string;
	html: string;
	/** Saved preference for the Open Tracking extension. Omitted by older API clients. */
	trackOpens?: boolean;
	/**
	 * The address this message is from: the mailbox's own address or one of its
	 * aliases. Omitted means "the mailbox address", or for a reply the address it
	 * was delivered to when that is an alias.
	 */
	from?: string;
}

export interface CreateDraftRequest extends Partial<DraftFields> {
	/** Reply to or forward this message (our message ID); the draft joins its thread. */
	parent?: { messageId: string; kind: "reply" | "forward" };
}

export interface UpdateDraftRequest extends DraftFields {
	/** The version last read; omit to save regardless (older clients, agents). */
	version?: number;
}

export interface DraftDetail extends DraftFields {
	id: string;
	threadId: string;
	/** The address this draft sends from (the mailbox's own or one of its aliases). */
	from: string;
	trackOpens: boolean;
	attachments: AttachmentInfo[];
	/** Set while the message waits out the undo-send delay or its schedule. */
	sendAt: number | null;
	/** True when `sendAt` is a scheduled time rather than the undo-send window. */
	scheduled: boolean;
	/** Why the last send attempt failed, if it did. */
	sendError: string | null;
	/** Bumped on every save; a PUT with an older value answers 409 instead of overwriting. */
	version: number;
	updatedAt: number;
}

export interface SendResult {
	status: "queued" | "scheduled" | "sent";
	draftId: string;
	threadId: string;
	/** When a queued or scheduled message goes out (ms since epoch). */
	sendAt: number;
	/** Whether this send carried a tracking pixel. "off" also means “asked for, unavailable”. */
	tracking: "on" | "off";
}

export interface VacationSettings {
	enabled: boolean;
	/** Empty: "Re: <their subject>". */
	subject: string;
	/** Plain text. */
	message: string;
	/** Optional window (ms since epoch); outside it no replies are sent. */
	startAt: number | null;
	endAt: number | null;
	/** Only reply to saved contacts and people this mailbox has written to. */
	contactsOnly: boolean;
}

/** How much the mailbox stores. */
export interface MailboxUsage {
	messages: number;
	/** Raw size of all messages (what R2 holds, roughly). */
	messageBytes: number;
	/** A soft R2 budget; nothing is refused at this size, but the app warns. */
	messageLimitBytes: number;
	/** The mailbox database (index, metadata, bodies). */
	databaseBytes: number;
	/** New mail is refused once the database reaches this. */
	databaseLimitBytes: number;
	/** Successful snapshots kept for this mailbox. */
	snapshotCount: number;
	/** Bytes those snapshots take in R2, by their manifests. */
	snapshotBytes: number;
}

export interface MailboxSettings {
	/** Plain text, added below new messages and replies. */
	signature: string;
	/** How long "Undo" is offered after Send, in seconds (0 sends at once). */
	undoSendSeconds: number;
	/** Move mail from senders that fail authentication to Spam on arrival. */
	spamFilter: boolean;
	/** Hold mail from people this mailbox has never written to in the Screener. */
	screener: boolean;
	vacation: VacationSettings;
	/** What API tokens may do with sends from this mailbox. */
	agentSend: AgentSendMode;
	/** Addresses (`person@example.com`) or whole domains (`@example.com`) tokens may send to without approval. */
	allowedRecipients: string[];
	/** Age-based cleanup of the mailbox. Off by default. */
	retention: RetentionSettings;
	/** Per-alias writing identity, keyed by the alias's own address. */
	aliasIdentities: Record<string, AliasIdentity>;
	/** Where new messages start from; null means the mailbox's own address. */
	defaultFrom: string | null;
}

/** How mail sent from one alias presents itself, beyond its display name. */
export interface AliasIdentity {
	/**
	 * A signature for this alias. Missing means "use the mailbox signature";
	 * an empty string means "no signature for this alias".
	 */
	signature?: string;
	/** An optional Reply-To address; null sends replies to the From address as usual. */
	replyTo: string | null;
}

/** Move old conversations out of the Inbox or to Trash, in the background. */
export interface RetentionSettings {
	enabled: boolean;
	/** Move conversations out of the Inbox once their newest message is this old. */
	archiveAfterDays: number | null;
	/** Move conversations to Trash once their newest message is this old. Trash empties after 30 days. */
	trashAfterDays: number | null;
	/** Leave starred conversations where they are. */
	keepStarred: boolean;
}

export const DEFAULT_RETENTION: RetentionSettings = {
	enabled: false,
	archiveAfterDays: null,
	trashAfterDays: null,
	keepStarred: true,
};

/** A retention age below this feels like an accident rather than a policy. */
export const RETENTION_DAYS_MIN = 30;
export const RETENTION_DAYS_MAX = 3650;

/** The ages the settings panel offers, in whole months and years. */
export const RETENTION_CHOICES = [
	{ days: 90, label: "3 months" },
	{ days: 180, label: "6 months" },
	{ days: 365, label: "1 year" },
	{ days: 730, label: "2 years" },
	{ days: 1095, label: "3 years" },
	{ days: 1825, label: "5 years" },
] as const;

/** What a retention policy would touch, without changing anything. */
export interface RetentionPreview {
	archive: { conversations: number; messages: number };
	trash: { conversations: number; messages: number; bytes: number };
	/** Up to three subjects from the oldest conversations the policy would change. */
	subjects: string[];
	/** True when the preview stopped at the batch limit. */
	truncated: boolean;
}

/** The outcome of one retention pass. `more` means another pass is queued. */
export interface RetentionRunResult {
	archived: number;
	trashed: number;
	more: boolean;
}

/** `approve`: hold every send that isn't allowlisted. `draft_only`: tokens may only save drafts. */
export type AgentSendMode = "approve" | "draft_only" | "auto";

export const DEFAULT_VACATION: VacationSettings = {
	enabled: false,
	subject: "",
	message: "",
	startAt: null,
	endAt: null,
	// Reply only to saved contacts and people this mailbox has written to, unless
	// the owner deliberately widens it. A stranger cannot make the mailbox reflect
	// its away message to an address they chose.
	contactsOnly: true,
};

// ---- API tokens and agent send approvals ---------------------------------------

/** What a token may do. `admin` covers token and deployment management. */
export type Scope =
	| "mail:read"
	| "mail:send"
	| "mail:draft"
	| "mail:organize"
	| "mailboxes:manage"
	| "webhooks:manage"
	| "admin";

export const ALL_SCOPES: readonly Scope[] = [
	"mail:read",
	"mail:send",
	"mail:draft",
	"mail:organize",
	"mailboxes:manage",
	"webhooks:manage",
	"admin",
];

export const SCOPE_INFO: Record<Scope, { name: string; description: string }> = {
	"mail:read": { name: "Read mail", description: "List, search and open conversations, attachments and exports." },
	"mail:send": { name: "Send", description: "Send drafts and compose-and-send. Sends may wait for approval." },
	"mail:draft": { name: "Drafts", description: "Create, edit, attach to and discard drafts." },
	"mail:organize": {
		name: "Organise",
		description: "Labels, filters, blocked senders, snooze and message changes. Not mailbox settings, the agent-send approval policy, or forwarding mail out.",
	},
	"mailboxes:manage": {
		name: "Mailbox settings",
		description: "Change the mailbox's settings and approval policy, forward incoming mail out, and manage labels, filters and the address book.",
	},
	"webhooks:manage": { name: "Webhooks", description: "Manage webhook endpoints and delivery logs." },
	admin: { name: "Administration", description: "Manage API tokens, domains, mailboxes and members." },
};

/** A token as the API returns it: never the secret or its hash. */
export interface ApiToken {
	id: string;
	name: string;
	/** The person this token acts as. */
	email: string;
	scopes: Scope[];
	/** Empty means every mailbox the email can access. */
	mailboxIds: string[];
	createdBy: string;
	createdAt: number;
	expiresAt: number | null;
	lastUsedAt: number | null;
	lastUsedIp: string | null;
	revokedAt: number | null;
}

export interface CreateApiTokenRequest {
	name: string;
	email: string;
	scopes: Scope[];
	mailboxIds?: string[];
	expiresInDays?: number;
}

export interface CreateApiTokenResponse {
	/** `ttk_<id>_<secret>`; shown once and never stored. */
	token: string;
	tokenInfo: ApiToken;
}

export type ApprovalStatus = "pending" | "approved" | "rejected" | "sent" | "failed";

/** A token's send waiting for a person to decide. */
export interface ApprovalSummary {
	id: string;
	draftId: string;
	threadId: string | null;
	status: ApprovalStatus;
	to: EmailAddress[];
	cc: EmailAddress[];
	bcc: EmailAddress[];
	subject: string;
	snippet: string;
	attachmentCount: number;
	/** The token ID (or, for the legacy MCP token, its label). */
	requestedBy: string;
	/** A display name for the requesting token. */
	requestedByToken: string | null;
	createdAt: number;
	decidedBy: string | null;
	decidedAt: number | null;
	error: string | null;
}

/** A pending send with the draft's body, for preview and editing. */
export interface ApprovalDetail extends ApprovalSummary {
	html: string;
	trackOpens: boolean;
	attachments: AttachmentInfo[];
	/**
	 * The identity of the content this preview rendered. The approve (and edit)
	 * call must return it; if the draft changed since, the decision is refused.
	 */
	binding: string;
}

/** Returned by a send that was held instead of queued (HTTP 202). */
export interface ApprovalHold {
	status: "pending_approval";
	approvalId: string;
	mailboxId: string;
}

/** GET approvals?count=1 */
export interface ApprovalCount {
	count: number;
}

// ---- Organising ----------------------------------------------------------------

export interface SnoozeRequest {
	threadIds: string[];
	/** When the conversations come back (ms since epoch). */
	until: number;
}

export interface Contact {
	name: string;
	address: string;
}

/** What a filter does to matching incoming mail. */
export interface FilterActions {
	archive: boolean;
	markRead: boolean;
	star: boolean;
	important: boolean;
	trash: boolean;
	/** A user label to apply. */
	labelId: string | null;
	/** Forward a copy to this address as it arrives; null means don't. */
	forwardTo: string | null;
	/** Keep matching mail out of Spam even when its authentication fails. */
	neverSpam: boolean;
	/** Give the conversation to this member when it has no owner; null leaves it alone. */
	assignTo: string | null;
}

export interface MailFilter {
	id: string;
	/** Search syntax, e.g. `from:news@example.com has:attachment`. */
	query: string;
	actions: FilterActions;
	/** Rules run in position order; a paused rule is kept but never matches. */
	enabled: boolean;
	position: number;
	createdAt: number;
}

export interface UpdateMailFilterRequest {
	query?: string;
	actions?: FilterActions;
	enabled?: boolean;
}

/** POST /api/mailboxes/:id/filters/preview: what a rule would touch today. */
export interface FilterPreview {
	/** Conversations the rule matches now, excluding Trash, Spam, drafts and the outbox. */
	conversations: number;
	/** True when the count stopped at the service's batch limit. */
	truncated: boolean;
	/** Up to three subjects, so a broad rule is visible before it is saved. */
	subjects: string[];
}

export interface CreateFilterRequest {
	query: string;
	actions: FilterActions;
	/** Also apply to conversations already in the mailbox. */
	applyToExisting?: boolean;
}

export const UNDO_SEND_CHOICES = [0, 5, 10, 20, 30] as const;

/**
 * A send time this far ahead is a scheduled message rather than the undo-send
 * window (which is at most 30 seconds). Shared by the server and the UI.
 */
export const SCHEDULE_MARGIN_MS = 60_000;
/** Scheduled mail can go out at most a year ahead. */
export const MAX_SCHEDULE_MS = 365 * 24 * 60 * 60 * 1000;

/** Limits from Cloudflare Email Service. */
export const SEND_LIMITS = {
	recipients: 50,
	attachments: 32,
	messageBytes: 25 * 1024 * 1024,
	subjectChars: 998,
} as const;

// ---- Mail merge -----------------------------------------------------------------

export type MailMergeRecipientStatus = "pending" | "sending" | "sent" | "failed" | "cancelled";

export interface MailMergeRecipient {
	name: string;
	address: string;
	status: MailMergeRecipientStatus;
	/** Why the send failed, when it did. */
	error: string | null;
}

export interface MailMergeSummary {
	id: string;
	subject: string;
	total: number;
	sent: number;
	pending: number;
	sending: number;
	failed: number;
	cancelled: number;
	createdAt: number;
	cancelledAt: number | null;
	/** "running" until every message is sent or stopped. */
	status: "running" | "done" | "cancelled";
}

export interface MailMerge extends MailMergeSummary {
	recipients: MailMergeRecipient[];
}

export interface CreateMailMergeRequest {
	/** May contain {{name}}, {{first}}, {{email}} and {{company}}. */
	subject: string;
	html: string;
	recipients: { name: string; address: string }[];
	/** One of the mailbox's own addresses; the composer's From line. */
	from?: string;
}

export const MAIL_MERGE_LIMITS = {
	recipients: 500,
	subjectChars: 200,
	htmlChars: 200_000,
} as const;

// ---- Notifications ---------------------------------------------------------------

/** The event kinds each browser may turn off. */
export const PUSH_PREFERENCE_KEYS = ["newMail", "snooze", "assignment", "mention", "approval"] as const;

export type PushPreferenceKey = (typeof PUSH_PREFERENCE_KEYS)[number];

/** Per-browser notification choices. New subscriptions start with every kind on. */
export type PushPreferences = Record<PushPreferenceKey, boolean>;

export const DEFAULT_PUSH_PREFERENCES: PushPreferences = {
	newMail: true,
	snooze: true,
	assignment: true,
	mention: true,
	approval: true,
};

/** Accepts rows written by older versions, damaged JSON or a partial client object. */
export function normalizePushPreferences(value: unknown): PushPreferences {
	const source = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
	const result = { ...DEFAULT_PUSH_PREFERENCES };
	for (const key of PUSH_PREFERENCE_KEYS) {
		if (typeof source[key] === "boolean") result[key] = source[key];
	}
	return result;
}

/** Merges a client's partial update over the choices already stored for the browser. */
export function mergePushPreferences(current: PushPreferences, patch?: Partial<PushPreferences> | null): PushPreferences {
	return patch ? normalizePushPreferences({ ...current, ...patch }) : { ...current };
}

/** Reads the JSON column; anything unreadable means all event kinds stay on. */
export function parsePushPreferences(raw: string | null | undefined): PushPreferences {
	if (!raw) return { ...DEFAULT_PUSH_PREFERENCES };
	try {
		return normalizePushPreferences(JSON.parse(raw));
	} catch {
		return { ...DEFAULT_PUSH_PREFERENCES };
	}
}

/** What the server pushes to a browser (encrypted end to end); the service worker shows it. */
export type PushPayload =
	| {
			type: "mail";
			mailboxId: string;
			mailboxAddress: string;
			threadId: string;
			/** The sender. */
			title: string;
			/** Subject, then a line of the message. */
			body: string;
	  }
	| {
			type: "snooze";
			mailboxId: string;
			mailboxAddress: string;
			/** The conversation that came back, or null when several did. */
			threadId: string | null;
			title: string;
			body: string;
	  }
	| {
			type: "approval";
			mailboxId: string;
			mailboxAddress: string;
			approvalId: string;
			/** The draft's conversation, when it already has one. */
			threadId: string | null;
			title: string;
			body: string;
	  }
	| {
			type: "assignment";
			mailboxId: string;
			mailboxAddress: string;
			threadId: string;
			/** The conversation's subject, already shortened for a notification. */
			title: string;
			body: string;
	  }
	| {
			type: "mention";
			mailboxId: string;
			mailboxAddress: string;
			threadId: string;
			title: string;
			body: string;
	  }
	| { type: "test"; title: string; body: string };

/** GET /api/push: what a browser needs to subscribe. */
export interface PushConfig {
	/** VAPID public key (base64url), the `applicationServerKey`. */
	publicKey: string;
}

/** PUT /api/push/subscription */
export interface SavePushSubscriptionRequest {
	subscription: { endpoint: string; keys: { p256dh: string; auth: string } };
	/** Mailboxes this browser is notified about. Empty turns notifications off. */
	mailboxIds: string[];
	/** An older endpoint of this browser to forget (after the push service rotated it). */
	replaces?: string;
	/** Omitted by older clients: the choices already stored for this browser are kept. */
	preferences?: Partial<PushPreferences>;
}

/** GET /api/push/subscription?endpoint=… */
export interface PushSubscriptionState {
	mailboxIds: string[];
	preferences: PushPreferences;
}

// ---- Address book ----------------------------------------------------------------------

/** A saved contact. Each address belongs to at most one contact in a mailbox. */
export interface SavedContact {
	id: string;
	name: string;
	/** Lower-cased; the first is the one used when you email the contact. */
	emails: string[];
	phone: string;
	company: string;
	notes: string;
	createdAt: number;
	updatedAt: number;
}

export interface SavedContactInput {
	name: string;
	emails: string[];
	phone?: string;
	company?: string;
	notes?: string;
}

/** One address on a mailing list, with the name to show in the composer. */
export interface ContactGroupMember {
	name: string;
	address: string;
}

/** A named mailing list. Members may or may not be saved contacts. */
export interface ContactGroup {
	id: string;
	name: string;
	/** In the order they were added. */
	members: ContactGroupMember[];
	createdAt: number;
	updatedAt: number;
}

/** What the groups list needs without loading every member. */
export interface ContactGroupSummary {
	id: string;
	name: string;
	memberCount: number;
	createdAt: number;
	updatedAt: number;
}

export interface ContactGroupInput {
	name: string;
	members: ContactGroupMember[];
}

/** Someone you've written to or heard from who isn't in your contacts. */
export interface OtherContact {
	name: string;
	address: string;
	sentCount: number;
	receivedCount: number;
	lastContacted: number;
}

export interface ImportContactsResult {
	added: number;
	/** Existing contacts (matched by email) that gained details. */
	updated: number;
	/** Cards without a usable email address, or over the limit. */
	skipped: number;
	/** New mailing lists made from the cards' CATEGORIES. */
	groupsAdded: number;
}

export const ADDRESS_BOOK_LIMITS = {
	contacts: 5000,
	emailsPerContact: 10,
	name: 200,
	phone: 50,
	company: 200,
	notes: 2000,
	groups: 500,
	membersPerGroup: 200,
	groupName: 100,
	groupMemberName: 200,
} as const;

// ---- Importing mail -------------------------------------------------------------

/** The file formats a mailbox can import. */
export type ImportKind = "mbox" | "eml" | "zip";

export type ImportStatus = "uploading" | "queued" | "running" | "paused" | "done" | "failed" | "cancelled";

/** Limits for one import, shared by the Worker and the uploader in the browser. */
export const IMPORT_LIMITS = {
	/** The whole file; larger uploads are refused. */
	maxBytes: 2 * 1024 ** 3,
	/** One multipart PUT. */
	maxPartBytes: 10 * 1024 * 1024,
	/** How much of the file each PUT carries. */
	partSize: 8 * 1024 * 1024,
	maxParts: 10_000,
	/** A ZIP is read whole, so it must fit comfortably in a Worker's memory. */
	zipBytes: 64 * 1024 * 1024,
	/** Messages bigger than this are skipped, like inbound mail. */
	messageBytes: 25 * 1024 * 1024,
} as const;

export interface CreateImportRequest {
	kind: ImportKind;
	filename: string;
	size: number;
}

/** POST /api/mailboxes/:id/imports */
export interface CreateImportResponse {
	importId: string;
	uploadId: string;
	partSize: number;
}

/** PUT /api/mailboxes/:id/imports/:importId/parts/:partNumber */
export interface ImportPartResponse {
	etag: string;
}

/** POST /api/mailboxes/:id/imports/:importId/complete */
export interface CompleteImportRequest {
	parts: { partNumber: number; etag: string }[];
}

/** One import job and its progress. */
export interface ImportJob {
	id: string;
	kind: ImportKind;
	filename: string;
	/** The uploaded file's size in bytes. */
	size: number;
	status: ImportStatus;
	/** Where the reader continues: a byte offset for mbox/eml, an entry index for zip. */
	cursor: string | null;
	imported: number;
	/** Entries and messages deliberately left out (duplicates, non-.eml files, oversize messages). */
	skipped: number;
	/** Messages that couldn't be parsed. */
	failed: number;
	error: string | null;
	/** Set when this job restores a mailbox backup rather than importing a user's file. */
	restoreId: string | null;
	createdAt: number;
	updatedAt: number;
}
