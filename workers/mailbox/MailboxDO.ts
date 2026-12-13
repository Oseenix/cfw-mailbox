import { DurableObject } from "cloudflare:workers";
import {
	ALL_MAIL,
	ASSIGNED_MAIL,
	MANAGED_LABELS,
	MAX_SCHEDULE_MS,
	MAILBOX_BACKUP_FORMAT,
	SCHEDULE_MARGIN_MS,
	SEND_LIMITS,
	IMPORT_LIMITS,
	DEFAULT_RETENTION,
	THREAD_MENTIONS_MAX,
	THREAD_NOTES_MAX,
	THREAD_NOTE_MAX_LENGTH,
	type ApprovalDetail,
	type ApprovalStatus,
	type ApprovalSummary,
	type BlockedSender,
	type Contact,
	type ContactGroup,
	type ContactGroupInput,
	type ContactGroupSummary,
	type CreateDraftRequest,
	type ImportContactsResult,
	type OtherContact,
	type SavedContact,
	type SavedContactInput,
	type ScreenerAction,
	type ScreenerActionResult,
	type ScreenerSender,
	type SpamSignals,
	DEFAULT_VACATION,
	type AliasIdentity,
	type FilterActions,
	type FilterPreview,
	type MailFilter,
	type DraftDetail,
	type DraftFields,
	type ImportJob,
	type ImportKind,
	type ImportStatus,
	type MailboxBackupManifest,
	type MailboxJobSummary,
	type MailboxSettings,
	type MailboxUsage,
	type MailMerge,
	type MailMergeRecipient,
	type MailMergeSummary,
	type CreateMailMergeRequest,
	type MessageLabelChange,
	type RetentionPreview,
	type RetentionRunResult,
	type RetentionSettings,
	type ModifyResult,
	type SendResult,
} from "../../shared/api";
import type {
	AttachmentInfo,
	AuthResults,
	AssignThreadResult,
	EmailAddress,
	Label,
	MailboxEvent,
	MessageDetail,
	ThreadDetail,
	ThreadNote,
	ThreadPage,
	ThreadSummary,
} from "../../shared/api";
import type { MimeSource } from "../email/mime";
import { buildEmail, buildRawMime, describeSendError, normalizeMessageId, type OutgoingMessage, referencesHeader, transport } from "../email/outbound";
import { htmlToText, isReplySubject, makeSnippet, normalizeSubject, parseMessage, type ParsedMessage } from "../email/parse";
import {
	emailEntryName,
	inflateZipEntry,
	listZipEntries,
	mapImportLabels,
	MAX_IMPORT_MESSAGE_BYTES,
	MAX_IMPORT_ZIP_BYTES,
	nextMboxMessage,
	ZipEntryTooLargeError,
	type ImportReader,
} from "../email/import";
import { adminEmails } from "../auth/access";
import { addressInDomains, domainOf, isValidAddress, isValidDomain, normalizeAddress } from "../../shared/address";
import { runMigrations } from "../lib/migrate";
import { contentHash } from "../lib/hash";
import { getRegistry } from "../registry/RegistryDO";
import { fail, ok, type Result } from "../lib/result";
import { importKey, messageKeys, TEXT_LIMIT, INLINE_HTML_LIMIT } from "./keys";
import { exportMbox } from "../email/export";
import { putStream } from "../backup/r2";
import { parseSearch } from "../../shared/search";
import { renderMergeHtml, renderMergeTemplate } from "../../shared/merge";
import { MAILBOX_MIGRATIONS, reindexFilenames, SystemLabel } from "./schema";
import { compileSearch } from "./search";
import * as addressBook from "./address-book";
import * as contactGroups from "./contact-groups";
import type { VCardContact } from "../../shared/vcard";
import { isTrackingReady, signTrackingToken, trackingPixelUrl } from "../../extensions/tracking/pixel";
import { clickTrackingUrl, signClickToken } from "../../extensions/tracking/click";
import { latestStatus, deliverySummary, type DeliveryEvent, type DeliveryEventType, type DeliverySource, type DeliveryStatus, type MessageDelivery } from "../../shared/delivery";
import {
	analyticsWindow,
	AUTH_FAIL_VERDICTS,
	AUTH_METHODS,
	AUTH_NONE_VERDICTS,
	AUTH_PASS_VERDICTS,
	DAY_MS,
	rate,
	type AnalyticsAuthCounts,
	type AnalyticsDays,
	type AnalyticsFolderCounts,
	type AnalyticsResponse,
	type AnalyticsTimeseriesPoint,
	type AuthMethod,
} from "../../shared/analytics";
import type { WebhookEvent, WebhookEventData, WebhookEventDetail, WebhookEventType, WebhookFolder } from "../../shared/webhooks";
import { DELIVERY_WEBHOOK_TYPES } from "../webhooks/delivery";
import { webhookEnqueue } from "../webhooks/registry-client";
import { notifyApproval, notifyAssignment, notifyMention, notifySnoozed } from "../push/notify";

/** Everything needed to store one message. Blobs are already in R2. */
export interface IngestInput {
	id: string;
	messageId: string | null;
	/** SHA-256 of the raw message. A redelivery has the same hash; a distinct message does not. */
	contentHash?: string | null;
	inReplyTo: string | null;
	references: string[];
	from: EmailAddress;
	to: EmailAddress[];
	cc: EmailAddress[];
	bcc: EmailAddress[];
	replyTo: EmailAddress[];
	subject: string;
	sentAt: number;
	receivedAt: number;
	text: string | null;
	/** Inline HTML, or null when it's stored in R2 at htmlKey (or there is none). */
	html: string | null;
	htmlKey: string | null;
	rawKey: string | null;
	size: number;
	authResults: AuthResults | null;
	attachments: (AttachmentInfo & { r2Key: string })[];
	labelIds: string[];
	/**
	 * The envelope recipient this message was delivered to, without a plus tag
	 * (an alias or a catch-all address, possibly unknown to the directory). A
	 * reply defaults its From to it when it is one of the mailbox's aliases.
	 */
	deliveredTo?: string | null;
	/**
	 * Bulk, list, auto-reply or bounce mail (`Precedence: bulk`, `Auto-Submitted`,
	 * a no-reply sender, a delivery report). It governs the RFC 3834 vacation
	 * reply; the Screener no longer trusts these sender-written headers.
	 */
	automated?: boolean;
	/** A multipart/report delivery status notification, which is not first-contact mail. */
	deliveryReport?: boolean;
	/**
	 * Mail copied from another server (an import). It is stored like any other
	 * message but never emits a `message.received` webhook. `importMessage`
	 * bypasses this entirely; this flag is for importers that reuse `ingest`.
	 */
	imported?: boolean;
}

export type IngestResult =
	/** `notify`: the message is still unread in the Inbox after filters, so browsers should hear about it.
	 * `exclude`: people who get a more specific notification (an assignment) instead. */
	| { status: "stored"; threadId: string; merged?: string[]; notify?: { snippet: string; exclude?: string[] } }
	| { status: "duplicate"; threadId: string }
	| { status: "full" };

/** A message copied from another mail server, keeping its conversation and labels. */
export interface ImportInput extends IngestInput {
	threadId?: string | null;
	/**
	 * Fall back to "Re: <same subject>" when References are missing. Imports turn this
	 * off: old mail has too many collisions, so it threads by Message-ID only.
	 */
	threadBySubject?: boolean;
}

/**
 * A SQLite-backed Durable Object holds at most 10 GB. New mail is refused a little before
 * that, so there's room left to read, delete and move what's there. Mutable for tests.
 *
 * `messageBytes` is a soft R2 budget. The bucket itself has no per-mailbox limit, so
 * the app refuses nothing at this size; Settings and Analytics warn as it approaches.
 */
export const STORAGE_LIMITS = { databaseBytes: 9 * 1024 ** 3, messageBytes: 50 * 1024 ** 3 };

/** One message for the mbox export: its raw copy, or what's needed to rebuild it. */
export interface ExportItem {
	id: string;
	rawKey: string | null;
	labels: string[];
	receivedAt: number;
	source: Omit<MimeSource, "html" | "attachments"> & {
		html: string | null;
		htmlKey: string | null;
		attachments: (Omit<MimeSource["attachments"][number], "content"> & { r2Key: string })[];
	};
}

export interface StoredAttachment {
	filename: string;
	mimeType: string;
	disposition: "attachment" | "inline";
	r2Key: string;
}

/** A reply whose subject matches a thread this recent joins it even without References. */
const SUBJECT_THREAD_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_PARTICIPANTS = 10;
/** How many Message-IDs a message keeps: the window threading actually reads. */
export const MAX_REFERENCES = 50;

type ThreadRow = {
	id: string;
	subject: string;
	snippet: string;
	participants: string;
	message_count: number;
	has_attachments: number;
	last_message_at: number;
	label_ids: string | null;
	snoozed_until: number | null;
	outbox_send_at: number | null;
	delivery_status: string | null;
	opened: number;
	clicked: number;
	assigned_to: string | null;
};

type MessageRow = {
	id: string;
	thread_id: string;
	message_id: string | null;
	from_address: string;
	from_name: string | null;
	to: string;
	cc: string;
	bcc: string;
	reply_to: string;
	subject: string;
	snippet: string;
	text_body: string | null;
	html_body: string | null;
	html_key: string | null;
	auth_results: string | null;
	spam_signals: string | null;
	sent_at: number;
	received_at: number;
	label_ids: string | null;
	track_opens: number;
	tracking_origin: string | null;
	open_count: number | null;
	first_opened_at: number | null;
	last_opened_at: number | null;
	has_raw: number;
	delivery_status: string | null;
	delivered_to: string | null;
};

type ExportRow = MessageRow & {
	rowid: number;
	raw_key: string | null;
	in_reply_to: string | null;
	references: string;
	label_names: string | null;
};

/** The columns an export row needs, shared by the paged export and the one-message download. */
const EXPORT_SELECT = `SELECT m.rowid, m.*,
		(SELECT group_concat(l.name, char(31)) FROM message_labels ml JOIN labels l ON l.id = ml.label_id
		  WHERE ml.message_id = m.id) AS label_names
	 FROM messages m`;

type AttachmentRow = {
	id: string;
	message_id: string;
	filename: string;
	mime_type: string;
	size: number;
	content_id: string | null;
	disposition: "attachment" | "inline";
	r2_key: string;
};

type DeliveryEventRow = {
	id: string;
	email_id: string;
	type: DeliveryEventType;
	source: DeliverySource;
	recipient: string | null;
	url: string | null;
	error_cause: string | null;
	error_detail: string | null;
	metadata: string | null;
	occurred_at: number;
};

const THREAD_COLUMNS = `t.id, t.subject, t.snippet, t.participants, t.message_count, t.has_attachments, t.last_message_at,
	(SELECT group_concat(label_id) FROM thread_labels WHERE thread_id = t.id) AS label_ids,
	(SELECT until FROM snoozes WHERE thread_id = t.id) AS snoozed_until,
	(SELECT MIN(m.send_at) FROM messages m JOIN message_labels ml ON ml.message_id = m.id AND ml.label_id = 'OUTBOX'
	  WHERE m.thread_id = t.id) AS outbox_send_at,
	(SELECT m.delivery_status FROM messages m JOIN message_labels ml ON ml.message_id = m.id AND ml.label_id = 'SENT'
	  WHERE m.thread_id = t.id ORDER BY m.sent_at DESC LIMIT 1) AS delivery_status,
	EXISTS (SELECT 1 FROM delivery_events de JOIN messages m ON m.id = de.email_id
	  WHERE m.thread_id = t.id AND de.type = 'opened') AS opened,
	EXISTS (SELECT 1 FROM delivery_events de JOIN messages m ON m.id = de.email_id
	  WHERE m.thread_id = t.id AND de.type = 'clicked') AS clicked,
	t.assigned_to`;

function toThreadSummary(row: ThreadRow): ThreadSummary {
	const labelIds = row.label_ids ? row.label_ids.split(",").sort() : [];
	return {
		id: row.id,
		subject: row.subject,
		snippet: row.snippet,
		participants: JSON.parse(row.participants) as EmailAddress[],
		messageCount: row.message_count,
		hasAttachments: !!row.has_attachments,
		lastMessageAt: row.last_message_at,
		labelIds,
		unread: labelIds.includes(SystemLabel.UNREAD),
		snoozedUntil: row.snoozed_until,
		scheduledFor: row.outbox_send_at !== null && row.outbox_send_at > Date.now() + SCHEDULE_MARGIN_MS ? row.outbox_send_at : null,
		deliveryStatus: (row.delivery_status as DeliveryStatus | null) ?? null,
		opened: !!row.opened,
		clicked: !!row.clicked,
		assignedTo: row.assigned_to,
	};
}

/** How many messages of one conversation are sent at a time; the rest load on demand. */
const THREAD_PAGE = 50;

/** Oldest loaded message of a thread page, for loading what came before it. */
function encodeMessageCursor(row: { sent_at: number; received_at: number; id: string }): string {
	return `${row.sent_at}_${row.received_at}_${row.id}`;
}

function decodeMessageCursor(cursor: string | undefined): { sentAt: number; receivedAt: number; id: string } | null {
	if (!cursor) return null;
	const first = cursor.indexOf("_");
	const second = cursor.indexOf("_", first + 1);
	if (first <= 0 || second <= first) return null;
	const sentAt = Number(cursor.slice(0, first));
	const receivedAt = Number(cursor.slice(first + 1, second));
	const id = cursor.slice(second + 1);
	return Number.isFinite(sentAt) && Number.isFinite(receivedAt) && id ? { sentAt, receivedAt, id } : null;
}

function encodeCursor(row: { last_message_at: number; id: string }): string {
	return `${row.last_message_at}_${row.id}`;
}

function decodeCursor(cursor: string | undefined): { at: number; id: string } | null {
	if (!cursor) return null;
	const sep = cursor.indexOf("_");
	const at = Number(cursor.slice(0, sep));
	return sep > 0 && Number.isFinite(at) ? { at, id: cursor.slice(sep + 1) } : null;
}

/**
 * Threads in Trash or Spam are hidden from every other view, like Gmail.
 * Screened mail is hidden everywhere except the Screener (and Trash, which
 * still shows everything trashed). Spam also hides trashed threads; Trash
 * shows everything trashed.
 */
function hiddenLabelsFor(labelId: string): string[] {
	if (labelId === SystemLabel.TRASH) return [];
	if (labelId === SystemLabel.SCREENER) return [SystemLabel.TRASH, SystemLabel.SPAM];
	if (labelId === SystemLabel.SPAM) return [SystemLabel.TRASH, SystemLabel.SCREENER];
	return [SystemLabel.TRASH, SystemLabel.SPAM, SystemLabel.SCREENER];
}

/** The addresses stored in a note's `mentions` column, tolerating old or broken rows. */
function parseMentions(raw: string): string[] {
	try {
		const parsed = JSON.parse(raw) as unknown;
		return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === "string") : [];
	} catch {
		return [];
	}
}

/** The one-word folder an outbox event reports for a message's labels. */
function folderOf(labels: readonly string[]): WebhookFolder {
	if (labels.includes(SystemLabel.DRAFT)) return "draft";
	if (labels.includes(SystemLabel.OUTBOX)) return "outbox";
	if (labels.includes(SystemLabel.SENT)) return "sent";
	if (labels.includes(SystemLabel.SPAM)) return "spam";
	if (labels.includes(SystemLabel.TRASH)) return "trash";
	if (labels.includes(SystemLabel.SCREENER)) return "screener";
	if (labels.includes(SystemLabel.INBOX)) return "inbox";
	return "archive";
}

/** Addresses from a stored JSON recipient list. */
function addressesOf(raw: string | null): string[] {
	if (!raw) return [];
	try {
		return (JSON.parse(raw) as EmailAddress[]).map((a) => a.address).filter((a): a is string => !!a);
	} catch {
		return [];
	}
}

/** One row of the mailbox's webhook outbox, as the event stream returns it. */
export interface OutboxEventRow {
	id: number;
	eventId: string;
	type: string;
	payload: string;
	createdAt: number;
}

export interface WebhookFlushResult {
	ok: boolean;
	/** How many rows were handed to the directory. */
	sent: number;
}

/** Labels that apply to one message of a thread (the newest) rather than all of them. */
const LATEST_MESSAGE_ONLY = new Set<string>([SystemLabel.STARRED, SystemLabel.UNREAD]);

/** Names user labels can't take, so they don't look like system folders. */
const RESERVED_LABEL_NAMES = new Set(["inbox", "sent", "draft", "drafts", "spam", "trash", "starred", "important", "unread", "all mail", "all", "muted", "screener"]);
/** Gmail-style nesting: Work/Clients/Acme. */
const MAX_LABEL_DEPTH = 3;

/** Trims the name and the slashes around each segment; rejects empty, reserved or very deep paths. */
function normalizeLabelName(raw: string): Result<string> {
	const segments = raw
		.split("/")
		.map((segment) => segment.trim())
		.filter(Boolean);
	if (!segments.length) return fail("invalid", "Label name is required");
	if (segments.length > MAX_LABEL_DEPTH) return fail("invalid", `A label can be at most ${MAX_LABEL_DEPTH} levels deep`);
	const reserved = segments.find((segment) => RESERVED_LABEL_NAMES.has(segment.toLowerCase()));
	if (reserved) return fail("invalid", `"${reserved}" is reserved`);
	const name = segments.join("/");
	if (name.length > 100) return fail("invalid", "Label names can be at most 100 characters");
	return ok(name);
}

const MAX_BATCH = 500;
/** A folder-wide action returns undo records up to this many messages; beyond it, no undo record. */
const MAX_BULK_UNDO_CHANGES = 10_000;

const DEFAULT_SETTINGS: MailboxSettings = {
	signature: "",
	undoSendSeconds: 5,
	spamFilter: true,
	screener: false,
	vacation: DEFAULT_VACATION,
	agentSend: "approve",
	allowedRecipients: [],
	retention: DEFAULT_RETENTION,
	aliasIdentities: {},
	defaultFrom: null,
};
/** Trash and Spam are emptied of messages that have been there this long. */
export const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** Delivery events feed the Sent timeline and the 90-day Analytics window, then are pruned. */
const DELIVERY_EVENT_RETENTION_MS = 180 * 24 * 60 * 60 * 1000;
/** A sender gets at most one vacation reply in this period, like Gmail. */
const VACATION_INTERVAL_MS = 4 * 24 * 60 * 60 * 1000;
/** Most messages deleted per alarm run when emptying Trash/Spam; the alarm re-arms for the rest. */
const PURGE_BATCH = 500;
const MAX_FILTERS = 200;
/** One bounce report may name at most this many recipients before the rest are ignored. */
const MAX_DSN_RECIPIENTS = 100;
/** Most vacation replies one mailbox may send per hour, so rotating senders can't use it as a reflector. */
const MAX_VACATION_REPLIES_PER_HOUR = 20;
/** While a message is being handed to Email Service it is leased for this long; a crash mid-send retries after it. */
const SEND_LEASE_MS = 10 * 60 * 1000;
/** Delays before retrying a send that failed for a temporary reason. */
const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000];
/** Messages delivered per alarm run; the alarm re-arms itself for the rest. */
const SEND_BATCH = 10;
/** Personalized copies sent per merge batch; the alarm comes back for the rest. */
const MERGE_BATCH = 5;
/** The first merge batch starts just after the request returns. */
const MERGE_FIRST_BATCH_DELAY_MS = 1_000;
/** Gap between merge batches, so a long list is spread out. */
const MERGE_INTERVAL_MS = 30_000;
/** Total copies waiting across running merges; repeated creates can't pump more than this. */
const MAX_PENDING_MERGE_RECIPIENTS = 5_000;
/** Ignore repeat pixel fetches for the same message within this window. */
const OPEN_DEBOUNCE_MS = 60_000;
/** Repeat clicks on one link inside this window collapse into the first row. */
const CLICK_DEBOUNCE_MS = 60_000;
/** A public, reusable tracking URL cannot grow one message's click ledger past this. */
const MAX_CLICK_ROWS_PER_MESSAGE = 200;

/** Retention runs at most once a day, in bounded batches. */
const RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** Conversations archived or trashed per batch; the alarm comes back for more. */
const RETENTION_BATCH = 500;
/** Most batches one alarm or one manual run will do before yielding. */
const RETENTION_MAX_BATCHES = 5;
/** How soon to continue a retention run that still has work left. */
const RETENTION_RETRY_MS = 60 * 1000;

/** A retried request with the same Idempotency-Key gets the saved answer for this long. */
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
/** A reservation older than this is treated as abandoned (a crashed request). */
const IDEMPOTENCY_PENDING_TTL_MS = 15 * 60 * 1000;

/** What a caller should do with an Idempotency-Key. */
export type IdempotencyBeginning =
	| { state: "new" }
	| { state: "pending" }
	| { state: "done"; status: number; body: string };

/** How long the webhook outbox is kept (the event stream replays the same window). */
export const OUTBOX_RETENTION_MS = 24 * 60 * 60 * 1000;
/** Rows removed per alarm run; the next run takes the rest. */
const OUTBOX_PRUNE_BATCH = 1000;
/** Events read from the outbox in one go, both for fan-out and for the stream. */
export const OUTBOX_BATCH = 100;
/** Where the webhook cursor lives in Durable Object storage. */
const WEBHOOK_CURSOR_KEY = "webhook:cursor";

type DraftRow = {
	id: string;
	thread_id: string;
	from_address: string;
	from_name: string | null;
	to: string;
	cc: string;
	bcc: string;
	subject: string;
	html_body: string | null;
	text_body: string | null;
	in_reply_to: string | null;
	references: string | null;
	send_at: number | null;
	send_error: string | null;
	send_attempts: number;
	received_at: number;
	label_ids: string | null;
	track_opens: number;
	tracking_origin: string | null;
	queued_by: string | null;
	version: number;
};

const DRAFT_COLUMNS = `m.id, m.thread_id, m.from_address, m.from_name, m."to", m.cc, m.bcc, m.subject, m.html_body, m.text_body,
	m.in_reply_to, m."references", m.send_at, m.send_error, m.send_attempts, m.received_at, m.track_opens, m.tracking_origin, m.queued_by,
	m.version, (SELECT group_concat(label_id) FROM message_labels WHERE message_id = m.id) AS label_ids`;

type ApprovalRow = {
	id: string;
	draft_id: string;
	status: ApprovalStatus;
	requested_by: string;
	requested_by_token: string | null;
	created_at: number;
	decided_by: string | null;
	decided_at: number | null;
	error: string | null;
	/** A digest of the draft a person was shown; null on rows from before the binding. */
	content_binding: string | null;
};

/** A message row plus its snippet, for an approval's preview. */
type ApprovalMessageRow = DraftRow & { snippet: string };

const APPROVAL_STATUSES: readonly ApprovalStatus[] = ["pending", "approved", "rejected", "sent", "failed"];

type ImportRow = {
	id: string;
	kind: ImportKind;
	filename: string;
	r2_key: string;
	size: number;
	status: ImportStatus;
	cursor: string | null;
	imported: number;
	skipped: number;
	failed: number;
	error: string | null;
	/** Set when this import is a mailbox restore. */
	restore_id: string | null;
	restore_manifest_key: string | null;
	restore_metadata: number;
	created_at: number;
	updated_at: number;
};

function toImportJob(row: ImportRow): ImportJob {
	return {
		id: row.id,
		kind: row.kind,
		filename: row.filename,
		size: row.size,
		status: row.status,
		cursor: row.cursor,
		imported: row.imported,
		skipped: row.skipped,
		failed: row.failed,
		error: row.error,
		restoreId: row.restore_id ?? null,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

type OutboxSummaryRow = {
	id: string;
	thread_id: string;
	subject: string;
	send_error: string | null;
	send_at: number | null;
	sent_at: number;
};

/** The R2 multipart upload ID for a job still uploading (not a column: it is transient). */
const IMPORT_UPLOAD_KEY = "import:upload:";
/** An upload abandoned for this long is aborted and its parts removed. */
const IMPORT_UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;
/** Messages and source bytes handled per alarm run; the next run continues from the cursor. */
const IMPORT_BATCH_MESSAGES = 20;
export const IMPORT_BATCH_BYTES = 4 * 1024 * 1024;
/** A Date header further in the future than this is treated as bogus, as in inbound mail. */
const IMPORT_CLOCK_SKEW_MS = 24 * 60 * 60 * 1000;

type ImportOutcome = "imported" | "skipped" | "failed" | "full";

const FULL_IMPORT_MESSAGE = "The mailbox is full. Free some space and import the file again.";

/** A byte offset or ZIP entry index stored as text; anything unreadable starts over. */
function parseCursor(value: string | null): number {
	const n = Number(value ?? "0");
	return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
}

/** A stable id for an imported message, so a re-run is a no-op even before its Message-ID check. */
async function importedMessageId(messageId: string | null, bytes: Uint8Array, hash: string): Promise<string> {
	const data = messageId ? new TextEncoder().encode(`message-id:${messageId}\0content:${hash}`) : bytes;
	const buffer = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", buffer));
	let hex = "";
	for (const byte of digest.subarray(0, 16)) hex += byte.toString(16).padStart(2, "0");
	return `imp_${hex}`;
}

function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/** A filter's actions with every field present, including ones stored before a field existed. */
function normalizeFilterActions(a: Partial<FilterActions>): FilterActions {
	return {
		archive: a.archive ?? false,
		markRead: a.markRead ?? false,
		star: a.star ?? false,
		important: a.important ?? false,
		trash: a.trash ?? false,
		labelId: a.labelId ?? null,
		forwardTo: a.forwardTo ?? null,
		neverSpam: a.neverSpam ?? false,
		assignTo: a.assignTo ? normalizeAddress(a.assignTo) : null,
	};
}

/** The label changes a filter makes. */
function filterDelta(a: FilterActions): { add: string[]; remove: string[] } {
	const add: string[] = [];
	const remove: string[] = [];
	if (a.archive) remove.push(SystemLabel.INBOX);
	if (a.markRead) remove.push(SystemLabel.UNREAD);
	if (a.star) add.push(SystemLabel.STARRED);
	if (a.important) add.push(SystemLabel.IMPORTANT);
	if (a.labelId) add.push(a.labelId);
	if (a.neverSpam) {
		// The rescue that runs before filters adds INBOX; here only the Spam label goes.
		remove.push(SystemLabel.SPAM);
	}
	if (a.trash) {
		add.push(SystemLabel.TRASH);
		if (!remove.includes(SystemLabel.INBOX)) remove.push(SystemLabel.INBOX);
	}
	return { add, remove };
}

/** Verdicts that mean the sender wasn't authenticated by that method. */
const AUTH_FAIL = new Set(["fail", "softfail", "permerror", "temperror"]);

/**
 * A conservative spam signal from the receiving server's Authentication-Results.
 * A message is suspicious when DMARC failed, or when SPF failed and DKIM didn't
 * authenticate it either (forwarding and mailing lists usually keep one of them).
 * A missing record ("none") isn't treated as a failure by itself.
 */
export function authenticationProblems(auth: AuthResults | null): { suspicious: boolean; reasons: string[] } {
	if (!auth) return { suspicious: false, reasons: [] };
	const spfFailed = !!auth.spf && AUTH_FAIL.has(auth.spf);
	const dkimFailed = !auth.dkim || auth.dkim === "none" || AUTH_FAIL.has(auth.dkim);
	const dmarcFailed = auth.dmarc === "fail";
	if (!dmarcFailed && !(spfFailed && dkimFailed)) return { suspicious: false, reasons: [] };
	const reasons: string[] = [];
	if (spfFailed) reasons.push(`SPF ${auth.spf}`);
	if (dkimFailed) reasons.push(`DKIM ${auth.dkim ?? "none"}`);
	if (dmarcFailed) reasons.push(`DMARC ${auth.dmarc}`);
	return { suspicious: true, reasons };
}

/** Header-safe subject: no line breaks, within Email Service's limit. */
function cleanSubject(subject: string): string {
	return subject.replace(/[\r\n]+/g, " ").slice(0, SEND_LIMITS.subjectChars);
}

/**
 * One instance per mailbox, addressed by the registry's mailbox ID. Holds
 * every message, thread and label for that mailbox in its own SQLite
 * database, and pushes change notifications to open browser tabs.
 */
export class MailboxDO extends DurableObject<Env> {
	private sql: SqlStorage;
	/** A purge already in progress, shared by the alarm and a manual call. */
	private purgeRun: Promise<void> | null = null;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.sql = ctx.storage.sql;
		ctx.blockConcurrencyWhile(async () => runMigrations(ctx.storage, MAILBOX_MIGRATIONS));
	}

	// ---- Receiving ---------------------------------------------------------

	async hasMessage(messageId: string, contentHashValue?: string | null): Promise<boolean> {
		const rows = this.sql
			.exec<{ content_hash: string | null }>("SELECT content_hash FROM messages WHERE message_id = ?", messageId)
			.toArray();
		// A caller that has no hash keeps the old behaviour: any copy is a duplicate.
		// A stored row with no hash is unknown, not a match for a known hash.
		return rows.some((row) => !contentHashValue || row.content_hash === contentHashValue);
	}

	/** True when a message with this internal ID is stored, so its R2 objects are in use. */
	async hasMessageRow(id: string): Promise<boolean> {
		return this.sql.exec("SELECT 1 FROM messages WHERE id = ? LIMIT 1", id).toArray().length > 0;
	}

	/** Whether a message with the same bytes and no Message-ID is already stored. */
	async hasContentHash(hash: string): Promise<boolean> {
		return (
			this.sql
				.exec("SELECT 1 FROM messages WHERE message_id IS NULL AND content_hash = ? LIMIT 1", hash)
				.toArray().length > 0
		);
	}

	/** Stores a message and files it into a thread. Messages already stored (same Message-ID) are skipped. */
	async ingest(input: IngestInput): Promise<IngestResult> {
		if (this.ctx.storage.sql.databaseSize >= STORAGE_LIMITS.databaseBytes) return { status: "full" };
		// The Screener needs two facts that live outside this Durable Object, so look
		// them up before opening the synchronous transaction: the mailbox's own
		// addresses, and whether the sender is a local mailbox on this deployment.
		// When the Screener is off (the default) neither lookup is needed.
		const screening = this.screenerEnabled();
		const own = screening ? await this.ownAddresses() : null;
		const senderIsLocal = screening ? !!(await getRegistry(this.env).resolveAddress(input.from.address)) : false;
		/** Addresses a matching filter wants a copy sent to, and who saved the rule; sent after the transaction commits. */
		let forwardTo: { to: string; author: string | null }[] = [];
		/** Set when a filter routed this message to somebody, told about after the commit. */
		let autoAssigned: { threadId: string; to: string; subject: string } | null = null;
		const result = this.ctx.storage.transactionSync((): IngestResult => {
			if (input.messageId) {
				const existing = this.sql
					.exec<{ thread_id: string; content_hash: string | null }>(
						"SELECT thread_id, content_hash FROM messages WHERE message_id = ?",
						input.messageId,
					)
					.toArray();
				// A redelivery has the same content hash. A different message that
				// reuses the Message-ID has a different hash and is stored. A stored
				// row with no hash is unknown, so it cannot match a known hash.
				const duplicate = existing.find((row) => !input.contentHash || row.content_hash === input.contentHash);
				if (duplicate) return { status: "duplicate", threadId: duplicate.thread_id };
			} else if (input.contentHash) {
				const duplicate = this.sql
					.exec<{ thread_id: string }>(
						"SELECT thread_id FROM messages WHERE message_id IS NULL AND content_hash = ? LIMIT 1",
						input.contentHash,
					)
					.toArray()[0];
				if (duplicate) return { status: "duplicate", threadId: duplicate.thread_id };
			}

			const [found, ...strays] = this.findThreads(input);
			const threadId = found ?? this.createThread(input);
			this.insertMessage(threadId, input);
			// Judge the sender before filters: blocked or unauthenticated mail goes to Spam.
			const spam = this.spamSignalsFor(input);
			if (spam.signals) {
				this.sql.exec("UPDATE messages SET spam_signals = ? WHERE id = ?", JSON.stringify(spam.signals), input.id);
			}
			if (spam.fileAsSpam) {
				this.sql.exec("DELETE FROM message_labels WHERE message_id = ? AND label_id = 'INBOX'", input.id);
				this.sql.exec(
					"INSERT OR IGNORE INTO message_labels (message_id, label_id, added_at) VALUES (?, 'SPAM', ?)",
					input.id,
					input.receivedAt,
				);
			}
			// A never-spam rule can lift authentication failures, but never an
			// explicit block: blocked senders stay in Spam and stay unannounced.
			const rescued = spam.fileAsSpam && !spam.signals?.blocked && this.applyNeverSpam(input.id);
			const filedAsSpam = spam.fileAsSpam && !rescued;
			// Replies that arrived before this message started threads of their own; join them up.
			for (const stray of strays) this.mergeThread(stray, threadId);
			// New mail in a snoozed conversation brings it back, like Gmail.
			this.cancelSnoozes([threadId]);
			// First-contact screening comes after the Spam judgement and before filters, so a
			// filter that archives, trashes or labels the message still has the last word.
			let screened = false;
			if (!filedAsSpam && input.labelIds.includes(SystemLabel.INBOX) && this.shouldScreen(input, own, senderIsLocal, screening)) {
				this.sql.exec("DELETE FROM message_labels WHERE message_id = ? AND label_id = 'INBOX'", input.id);
				this.sql.exec("UPDATE messages SET screened_at = ? WHERE id = ?", input.receivedAt, input.id);
				this.sql.exec(
					"INSERT OR IGNORE INTO message_labels (message_id, label_id, added_at) VALUES (?, 'SCREENER', ?)",
					input.id,
					input.receivedAt,
				);
				screened = true;
			}
			if (!filedAsSpam && (input.labelIds.includes(SystemLabel.INBOX) || screened)) {
				const applied = this.applyFilters(input.id);
				forwardTo = applied.forwards;
				// Screened mail deliberately stays quiet until somebody allows the sender.
				autoAssigned = screened ? null : applied.assigned;
				this.recordContacts([input.from], "received", input.receivedAt);
				// A muted conversation stays out of the Inbox (and so out of notifications), like Gmail.
				if (!screened && this.isMuted(threadId)) {
					this.sql.exec("DELETE FROM message_labels WHERE message_id = ? AND label_id = 'INBOX'", input.id);
				}
			}
			this.recomputeThread(threadId);
			// Imported mail is not new mail: no webhook, no push. Blocked senders are
			// filed as Spam but never announced, so an endpoint can't be used to probe
			// who is writing to a mailbox that has blocked them.
			if (!input.imported && !spam.signals?.blocked) {
				this.emitEvent("message.received", input.id, undefined, `r_${input.id}`);
			}
			const row = this.sql
				.exec<{ snippet: string; inbox: number }>(
					`SELECT snippet, (SELECT COUNT(*) FROM message_labels WHERE message_id = ?1 AND label_id IN ('INBOX', 'UNREAD')) = 2
					   AND NOT EXISTS (SELECT 1 FROM message_labels WHERE message_id = ?1 AND label_id IN ('SPAM', 'TRASH')) AS inbox
					 FROM messages WHERE id = ?1`,
					input.id,
				)
				.toArray()[0];
			return {
				status: "stored",
				threadId,
				merged: strays,
				notify: row?.inbox ? { snippet: row.snippet, exclude: autoAssigned ? [autoAssigned.to] : undefined } : undefined,
			};
		});

		if (result.status === "stored") {
			this.broadcast({ type: "threads.changed", threadIds: [result.threadId, ...(result.merged ?? [])] });
			if (forwardTo.length) await this.forwardCopies(input.id, await this.authorizedForwardTargets(forwardTo));
			if (autoAssigned && !input.imported) await this.announceAssignment(autoAssigned);
			// A filter may have sent it to Trash, which starts the 30-day clock.
			await this.scheduleAlarm();
			this.flushWebhooksSoon();
		}
		return result;
	}

	/**
	 * Stores a message copied from another server. Unlike `ingest`, it keeps the source
	 * message ID and conversation, uses the labels the caller supplies, and never runs
	 * filters, notifications or vacation replies. Re-importing the same message is a no-op.
	 */
	async importMessage(input: ImportInput): Promise<IngestResult> {
		if (this.ctx.storage.sql.databaseSize >= STORAGE_LIMITS.databaseBytes) return { status: "full" };
		const result = this.ctx.storage.transactionSync((): IngestResult => {
			const existing = this.sql
				.exec<{ thread_id: string }>("SELECT thread_id FROM messages WHERE id = ? LIMIT 1", input.id)
				.toArray()[0];
			if (existing) return { status: "duplicate", threadId: existing.thread_id };
			// The same message may already be here from ordinary delivery; a second
			// copy of the same content is a no-op. A distinct message that reuses
			// the Message-ID is kept.
			// Imports and restores are idempotent by Message-ID: an mbox rebuild can
			// change the raw bytes, so comparing hashes would duplicate restored mail.
			if (input.messageId) {
				const sameMessage = this.sql
					.exec<{ thread_id: string }>("SELECT thread_id FROM messages WHERE message_id = ? LIMIT 1", input.messageId)
					.toArray()[0];
				if (sameMessage) return { status: "duplicate", threadId: sameMessage.thread_id };
			} else if (input.contentHash) {
				const sameBytes = this.sql
					.exec<{ thread_id: string }>(
						"SELECT thread_id FROM messages WHERE message_id IS NULL AND content_hash = ? LIMIT 1",
						input.contentHash,
					)
					.toArray()[0];
				if (sameBytes) return { status: "duplicate", threadId: sameBytes.thread_id };
			}

			const [found, ...strays] = this.findThreads(input, input.threadBySubject !== false);
			const threadId = input.threadId ? this.ensureThread(input.threadId, input.subject) : (found ?? this.createThread(input));
			if (found && found !== threadId) this.mergeThread(found, threadId);
			this.insertMessage(threadId, input);
			for (const stray of strays) this.mergeThread(stray, threadId);
			this.recomputeThread(threadId);
			return { status: "stored", threadId };
		});
		if (result.status === "stored") {
			// Imported Trash/Spam needs the alarm that empties them in 30 days.
			await this.scheduleAlarm();
			this.broadcast({ type: "threads.changed", threadIds: [result.threadId] });
		}
		return result;
	}

	// ---- Importing old mail ------------------------------------------------

	/** Import jobs, newest first. */
	async listImports(): Promise<ImportJob[]> {
		return this.sql
			.exec<ImportRow>("SELECT * FROM imports ORDER BY created_at DESC, id DESC LIMIT 100")
			.toArray()
			.map(toImportJob);
	}

	/** A bounded queue view for the admin Operations section. */
	async jobSummary(): Promise<MailboxJobSummary> {
		const importCounts = this.sql
			.exec<{ status: string; n: number }>("SELECT status, count(*) AS n FROM imports WHERE status IN ('running', 'failed') GROUP BY status")
			.toArray();
		const importRows = this.sql
			.exec<ImportRow>("SELECT * FROM imports WHERE status IN ('running', 'failed') ORDER BY updated_at DESC, id DESC LIMIT 10")
			.toArray()
			.map(toImportJob);
		const outboxCounts = this.sql
			.exec<{ queued: number; failed: number }>(
				`SELECT
					(SELECT count(*) FROM messages m JOIN message_labels ml ON ml.message_id = m.id
					 WHERE ml.label_id = 'OUTBOX' AND m.send_error IS NULL) AS queued,
					(SELECT count(*) FROM messages WHERE send_error IS NOT NULL) AS failed`,
			)
			.one();
		const failedRows = this.sql
			.exec<OutboxSummaryRow>(
				`SELECT id, thread_id, subject, send_error, send_at, sent_at
				 FROM messages WHERE send_error IS NOT NULL
				 ORDER BY sent_at DESC, id DESC LIMIT 10`,
			)
			.toArray()
			.map((row) => ({
				id: row.id,
				threadId: row.thread_id,
				subject: row.subject,
				error: row.send_error,
				scheduledFor: row.send_at,
				createdAt: row.sent_at,
			}));
		return {
			imports: {
				running: Number(importCounts.find((row) => row.status === "running")?.n ?? 0),
				failed: Number(importCounts.find((row) => row.status === "failed")?.n ?? 0),
				rows: importRows,
			},
			outbox: {
				queued: Number(outboxCounts.queued ?? 0),
				failed: Number(outboxCounts.failed ?? 0),
				rows: failedRows,
			},
		};
	}

	async getImport(id: string): Promise<ImportJob | null> {
		const row = this.importRow(id);
		return row ? toImportJob(row) : null;
	}

	/** Starts a job and its R2 multipart upload. The caller uploads parts straight to R2. */
	async createImport(input: { kind: ImportKind; filename: string; size: number }): Promise<{ job: ImportJob; uploadId: string }> {
		const mailboxId = this.ctx.id.name;
		if (!mailboxId) throw new Error("This mailbox has no ID");
		const id = crypto.randomUUID();
		const key = importKey(mailboxId, id, input.filename);
		const upload = await this.env.BUCKET.createMultipartUpload(key, { httpMetadata: { contentType: "application/octet-stream" } });
		const now = Date.now();
		this.sql.exec(
			`INSERT INTO imports (id, kind, filename, r2_key, size, status, cursor, imported, skipped, failed, error, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, 'uploading', NULL, 0, 0, 0, NULL, ?, ?)`,
			id,
			input.kind,
			input.filename,
			key,
			input.size,
			now,
			now,
		);
		await this.ctx.storage.put(IMPORT_UPLOAD_KEY + id, upload.uploadId);
		// Wake up in a day if the upload is abandoned, so its parts don't linger.
		await this.scheduleAlarm();
		return { job: toImportJob(this.importRow(id)!), uploadId: upload.uploadId };
	}

	/** Where to upload a part, and whether the job is still accepting them. */
	async getImportUpload(id: string): Promise<{ job: ImportJob; uploadId: string | null; r2Key: string } | null> {
		const row = this.importRow(id);
		if (!row) return null;
		const uploadId = (await this.ctx.storage.get<string>(IMPORT_UPLOAD_KEY + id)) ?? null;
		return { job: toImportJob(row), uploadId, r2Key: row.r2_key };
	}

	/** The upload is complete: measure it, queue it and wake the alarm that reads it. */
	async completeImport(id: string): Promise<Result<ImportJob>> {
		const row = this.importRow(id);
		if (!row) return fail("not_found", "Import not found");
		if (row.status !== "uploading") return fail("conflict", "This upload was already finished");
		// The declared size in the create request is a client claim. R2 knows what
		// was actually assembled, so enforce the per-kind cap on that measurement.
		const head = await this.env.BUCKET.head(row.r2_key);
		if (!head) {
			this.sql.exec(
				"UPDATE imports SET status = 'failed', error = ?, updated_at = ? WHERE id = ?",
				"The uploaded file is missing. Start the import again.",
				Date.now(),
				id,
			);
			await this.ctx.storage.delete(IMPORT_UPLOAD_KEY + id);
			return fail("not_found", "The uploaded file is missing. Start the import again.");
		}
		// A single .eml over 25 MB is still accepted and skipped by the job (an mbox
		// may hold such a message); the job-level cap is what an oversized upload
		// must not outrun.
		const cap = row.kind === "zip" ? MAX_IMPORT_ZIP_BYTES : IMPORT_LIMITS.maxBytes;
		if (head.size > cap) {
			await this.env.BUCKET.delete(row.r2_key).catch(() => {});
			await this.ctx.storage.delete(IMPORT_UPLOAD_KEY + id);
			const message =
				row.kind === "zip"
					? "ZIP files can be at most 100 MB. Import the .eml files one by one instead."
					: "Import files can be at most 2 GB.";
			this.sql.exec(
				"UPDATE imports SET status = 'failed', size = ?, error = ?, updated_at = ? WHERE id = ?",
				head.size,
				message,
				Date.now(),
				id,
			);
			return fail("too_large", message);
		}
		this.sql.exec("UPDATE imports SET status = 'queued', size = ?, updated_at = ? WHERE id = ?", head.size, Date.now(), id);
		await this.ctx.storage.delete(IMPORT_UPLOAD_KEY + id);
		await this.scheduleAlarm();
		return ok(toImportJob(this.importRow(id)!));
	}

	async pauseImport(id: string): Promise<Result<ImportJob>> {
		const row = this.importRow(id);
		if (!row) return fail("not_found", "Import not found");
		if (row.status !== "queued" && row.status !== "running") return fail("conflict", "This import isn't running");
		this.sql.exec("UPDATE imports SET status = 'paused', updated_at = ? WHERE id = ?", Date.now(), id);
		await this.scheduleAlarm();
		return ok(toImportJob(this.importRow(id)!));
	}

	async resumeImport(id: string): Promise<Result<ImportJob>> {
		const row = this.importRow(id);
		if (!row) return fail("not_found", "Import not found");
		if (row.status !== "paused") return fail("conflict", "This import isn't paused");
		this.sql.exec("UPDATE imports SET status = 'queued', updated_at = ? WHERE id = ?", Date.now(), id);
		await this.scheduleAlarm();
		return ok(toImportJob(this.importRow(id)!));
	}

	/** Stops a job, aborts a half-finished upload and removes the uploaded file. The row stays as a record. */
	async cancelImport(id: string): Promise<Result<ImportJob>> {
		const row = this.importRow(id);
		if (!row) return fail("not_found", "Import not found");
		if (row.status === "done") return fail("conflict", "This import already finished");
		if (row.status !== "cancelled") {
			this.sql.exec("UPDATE imports SET status = 'cancelled', updated_at = ? WHERE id = ?", Date.now(), id);
			await this.abortImportUpload(row);
			if (!row.restore_id) await this.env.BUCKET.delete(row.r2_key).catch(() => {});
			await this.scheduleAlarm();
		}
		return ok(toImportJob(this.importRow(id)!));
	}

	private async abortImportUpload(row: ImportRow): Promise<void> {
		const uploadId = await this.ctx.storage.get<string>(IMPORT_UPLOAD_KEY + row.id);
		if (uploadId) {
			await this.env.BUCKET.resumeMultipartUpload(row.r2_key, uploadId)
				.abort()
				.catch((err) => console.warn("Import upload abort failed", String(err)));
		}
		await this.ctx.storage.delete(IMPORT_UPLOAD_KEY + row.id);
	}

	private importRow(id: string): ImportRow | null {
		return this.sql.exec<ImportRow>("SELECT * FROM imports WHERE id = ?", id).toArray()[0] ?? null;
	}

	private importStillRunning(id: string): boolean {
		return this.sql.exec<{ status: string }>("SELECT status FROM imports WHERE id = ?", id).toArray()[0]?.status === "running";
	}

	/** Aborts multipart uploads whose job has sat in `uploading` past the TTL. */
	private async expireStalledUploads(): Promise<void> {
		const cutoff = Date.now() - IMPORT_UPLOAD_TTL_MS;
		const rows = this.sql
			.exec<{ id: string; r2_key: string }>("SELECT id, r2_key FROM imports WHERE status = 'uploading' AND created_at < ?", cutoff)
			.toArray();
		for (const row of rows) {
			const uploadId = await this.ctx.storage.get<string>(IMPORT_UPLOAD_KEY + row.id);
			if (uploadId) {
				await this.env.BUCKET.resumeMultipartUpload(row.r2_key, uploadId)
					.abort()
					.catch(() => {});
			}
			await this.env.BUCKET.delete(row.r2_key).catch(() => {});
			await this.ctx.storage.delete(IMPORT_UPLOAD_KEY + row.id);
			this.sql.exec(
				"UPDATE imports SET status = 'cancelled', error = ?, updated_at = ? WHERE id = ? AND status = 'uploading'",
				"The upload was not finished in time",
				Date.now(),
				row.id,
			);
		}
	}

	/**
	 * The next bounded slice of the oldest active import. The alarm calls this once per
	 * run: at most about 20 messages or 4 MiB of source, then the job re-arms for the rest.
	 */
	private async processImportBatch(): Promise<void> {
		const row = this.sql
			.exec<ImportRow>("SELECT * FROM imports WHERE status IN ('queued', 'running') ORDER BY created_at LIMIT 1")
			.toArray()[0];
		if (!row) return;
		if (row.status === "queued") {
			this.sql.exec("UPDATE imports SET status = 'running', updated_at = ? WHERE id = ?", Date.now(), row.id);
		}
		const counters = { imported: row.imported, skipped: row.skipped, failed: row.failed };
		try {
			if (row.kind === "mbox") await this.importMbox(row, counters);
			else if (row.kind === "eml") await this.importEml(row, counters);
			else await this.importZip(row, counters);
		} catch (err) {
			console.warn("Import failed", { id: row.id, err: String(err) });
			await this.finishImport(row, "failed", `The import stopped: ${errorText(err)}`);
		}
	}

	private async importMbox(row: ImportRow, counters: { imported: number; skipped: number; failed: number }): Promise<void> {
		const head = await this.env.BUCKET.head(row.r2_key);
		if (!head) {
			await this.finishImport(row, "failed", "The uploaded file is missing. Start the import again.");
			return;
		}
		const key = row.r2_key;
		const reader: ImportReader = {
			size: head.size,
			read: async (offset, length) => {
				const object = await this.env.BUCKET.get(key, { range: { offset, length } });
				return object ? new Uint8Array(await object.arrayBuffer()) : new Uint8Array();
			},
		};
		let cursor = parseCursor(row.cursor);
		let messages = 0;
		let bytes = 0;
		while (messages < IMPORT_BATCH_MESSAGES && bytes < IMPORT_BATCH_BYTES) {
			if (!this.importStillRunning(row.id)) return;
			const next = await nextMboxMessage(reader, cursor);
			if (!next) break;
			cursor = next.next;
			if ("oversize" in next) {
				counters.skipped++;
				this.writeImportProgress(row.id, cursor, counters);
				continue;
			}
			if (!this.importStillRunning(row.id)) return;
			const outcome = await this.storeImportedMessage(next.bytes);
			messages++;
			bytes += next.bytes.length;
			if (outcome === "full") {
				await this.finishImport(row, "failed", FULL_IMPORT_MESSAGE);
				return;
			}
			counters[outcome]++;
			this.writeImportProgress(row.id, cursor, counters);
		}
		if (cursor >= reader.size) await this.finishMboxJob(row);
	}

	private async importEml(row: ImportRow, counters: { imported: number; skipped: number; failed: number }): Promise<void> {
		if (parseCursor(row.cursor) > 0) {
			await this.finishImport(row, "done");
			return;
		}
		const head = await this.env.BUCKET.head(row.r2_key);
		if (!head) {
			await this.finishImport(row, "failed", "The uploaded file is missing. Start the import again.");
			return;
		}
		// Check the stored size before reading the whole object into memory.
		if (head.size > MAX_IMPORT_MESSAGE_BYTES) {
			counters.skipped++;
			this.writeImportProgress(row.id, head.size, counters);
			await this.finishImport(row, "done");
			return;
		}
		const object = await this.env.BUCKET.get(row.r2_key);
		if (!object) {
			await this.finishImport(row, "failed", "The uploaded file is missing. Start the import again.");
			return;
		}
		const bytes = new Uint8Array(await object.arrayBuffer());
		if (bytes.byteLength > MAX_IMPORT_MESSAGE_BYTES) {
			counters.skipped++;
		} else {
			if (!this.importStillRunning(row.id)) return;
			const outcome = await this.storeImportedMessage(bytes);
			if (outcome === "full") {
				await this.finishImport(row, "failed", FULL_IMPORT_MESSAGE);
				return;
			}
			counters[outcome]++;
		}
		this.writeImportProgress(row.id, bytes.byteLength, counters);
		await this.finishImport(row, "done");
	}

	private async importZip(row: ImportRow, counters: { imported: number; skipped: number; failed: number }): Promise<void> {
		if (row.size > MAX_IMPORT_ZIP_BYTES) {
			await this.finishImport(row, "failed", "ZIP files can be at most 100 MB. Unzip it and import the .eml files instead.");
			return;
		}
		const object = await this.env.BUCKET.get(row.r2_key);
		if (!object) {
			await this.finishImport(row, "failed", "The uploaded file is missing. Start the import again.");
			return;
		}
		const zip = new Uint8Array(await object.arrayBuffer());
		let entries;
		try {
			entries = listZipEntries(zip);
		} catch (err) {
			await this.finishImport(row, "failed", errorText(err));
			return;
		}
		let index = parseCursor(row.cursor);
		let messages = 0;
		let bytes = 0;
		while (index < entries.length && messages < IMPORT_BATCH_MESSAGES && bytes < IMPORT_BATCH_BYTES) {
			if (!this.importStillRunning(row.id)) return;
			const entry = entries[index++]!;
			const name = entry.encrypted ? null : emailEntryName(entry.name);
			if (!name) {
				counters.skipped++;
				this.writeImportProgress(row.id, index, counters);
				continue;
			}
			if (entry.uncompressedSize > MAX_IMPORT_MESSAGE_BYTES) {
				counters.skipped++;
				this.writeImportProgress(row.id, index, counters);
				continue;
			}
			let content: Uint8Array;
			try {
				content = inflateZipEntry(zip, entry);
			} catch (err) {
				if (err instanceof ZipEntryTooLargeError) counters.skipped++;
				else counters.failed++;
				this.writeImportProgress(row.id, index, counters);
				continue;
			}
			if (content.byteLength > MAX_IMPORT_MESSAGE_BYTES) {
				counters.skipped++;
				this.writeImportProgress(row.id, index, counters);
				continue;
			}
			if (!this.importStillRunning(row.id)) return;
			const outcome = await this.storeImportedMessage(content);
			messages++;
			bytes += content.length;
			if (outcome === "full") {
				await this.finishImport(row, "failed", FULL_IMPORT_MESSAGE);
				return;
			}
			counters[outcome]++;
			this.writeImportProgress(row.id, index, counters);
		}
		if (index >= entries.length) await this.finishImport(row, "done");
	}

	/** Parses one message and files it as imported mail. R2 blobs are written before the row. */
	private async storeImportedMessage(bytes: Uint8Array): Promise<ImportOutcome> {
		if (bytes.byteLength > MAX_IMPORT_MESSAGE_BYTES) return "skipped";
		let parsed: ParsedMessage;
		try {
			parsed = await parseMessage(bytes);
		} catch {
			return "failed";
		}
		const mailboxId = this.ctx.id.name;
		if (!mailboxId) return "failed";

		const hash = await contentHash(bytes);
		const id = await importedMessageId(parsed.messageId, bytes, hash);
		// Imports and restores are idempotent by Message-ID: an mbox rebuild can
		// change the raw bytes, so comparing hashes would duplicate restored mail.
		if (parsed.messageId) {
			const exists = this.sql.exec("SELECT 1 FROM messages WHERE message_id = ? LIMIT 1", parsed.messageId).toArray().length > 0;
			if (exists) return "skipped";
		}
		if (this.sql.exec("SELECT 1 FROM messages WHERE id = ? LIMIT 1", id).toArray().length > 0) return "skipped";

		const keys = messageKeys(mailboxId, id);
		const attachments = parsed.attachments.map((a) => ({ ...a, id: crypto.randomUUID() }));
		const htmlInR2 = parsed.html !== null && parsed.html.length > INLINE_HTML_LIMIT;
		const uploaded = [keys.raw, ...(htmlInR2 ? [keys.html] : []), ...attachments.map((a) => keys.attachment(a.id))];

		try {
			await Promise.all([
				this.env.BUCKET.put(keys.raw, bytes, { httpMetadata: { contentType: "message/rfc822" } }),
				htmlInR2 ? this.env.BUCKET.put(keys.html, parsed.html!, { httpMetadata: { contentType: "text/html; charset=utf-8" } }) : null,
				...attachments.map((a) => this.env.BUCKET.put(keys.attachment(a.id), a.content, { httpMetadata: { contentType: a.mimeType } })),
			]);

			const mapped = mapImportLabels(parsed.labelHeader, parsed.statusFlags);
			const labelIds = new Set(mapped.system);
			for (const name of mapped.users) {
				const labelId = this.ensureImportLabel(name);
				if (labelId) labelIds.add(labelId);
			}
			if (mapped.starred) labelIds.add(SystemLabel.STARRED);
			if (mapped.read) labelIds.delete(SystemLabel.UNREAD);
			else labelIds.add(SystemLabel.UNREAD);

			const now = Date.now();
			// Keep the message's own date, clamped the way inbound mail is; it sorts the list.
			const sentAt =
				parsed.sentAt !== null && parsed.sentAt >= 0 && parsed.sentAt <= now + IMPORT_CLOCK_SKEW_MS ? parsed.sentAt : now;
			// A backup carries the original received time; ordinary imports use the Date header.
			const receivedAt =
				parsed.receivedAt !== null && parsed.receivedAt >= 0 && parsed.receivedAt <= now + IMPORT_CLOCK_SKEW_MS
					? parsed.receivedAt
					: sentAt;
			const input: ImportInput = {
				id,
				messageId: parsed.messageId,
				contentHash: hash,
				inReplyTo: parsed.inReplyTo,
				references: parsed.references.slice(-MAX_REFERENCES),
				from: parsed.from.address ? parsed.from : { name: "", address: "unknown@import.invalid" },
				to: parsed.to,
				cc: parsed.cc,
				bcc: parsed.bcc,
				replyTo: parsed.replyTo,
				subject: parsed.subject,
				sentAt,
				receivedAt,
				text: (parsed.text ?? (parsed.html ? htmlToText(parsed.html) : null))?.slice(0, TEXT_LIMIT) || null,
				html: htmlInR2 ? null : parsed.html,
				htmlKey: htmlInR2 ? keys.html : null,
				rawKey: keys.raw,
				size: bytes.byteLength,
				authResults: null,
				attachments: attachments.map(({ content: _content, ...a }) => ({ ...a, r2Key: keys.attachment(a.id) })),
				labelIds: [...labelIds],
				imported: true,
				threadBySubject: false,
			};

			const result = await this.importMessage(input);
			if (result.status === "full") {
				await this.env.BUCKET.delete(uploaded).catch(() => {});
				return "full";
			}
			if (result.status === "duplicate") {
				await this.env.BUCKET.delete(uploaded).catch(() => {});
				return "skipped";
			}
			return "imported";
		} catch (err) {
			await this.env.BUCKET.delete(uploaded).catch(() => {});
			console.warn("Imported message failed", String(err));
			return "failed";
		}
	}

	/** A user label by name, created on first use; reserved names are ignored. */
	private ensureImportLabel(rawName: string): string | null {
		const normalized = normalizeLabelName(rawName.slice(0, 100));
		if (!normalized.ok) return null;
		const name = normalized.value;
		this.ensureLabelAncestors(name);
		const existing = this.sql.exec<{ id: string }>("SELECT id FROM labels WHERE name = ? COLLATE NOCASE", name).toArray()[0];
		if (existing) return existing.id;
		const id = crypto.randomUUID();
		this.sql.exec("INSERT INTO labels (id, name, type, color, created_at) VALUES (?, ?, 'user', NULL, ?)", id, name, Date.now());
		return id;
	}

	/** Creates any missing parents of a nested label (Work for Work/Clients). Call inside a transaction. */
	private ensureLabelAncestors(name: string): void {
		const segments = name.split("/");
		for (let depth = 1; depth < segments.length; depth++) {
			const parent = segments.slice(0, depth).join("/");
			const exists = this.sql.exec("SELECT 1 FROM labels WHERE name = ? COLLATE NOCASE", parent).toArray().length > 0;
			if (!exists) {
				this.sql.exec(
					"INSERT INTO labels (id, name, type, color, created_at) VALUES (?, ?, 'user', NULL, ?)",
					crypto.randomUUID(),
					parent,
					Date.now(),
				);
			}
		}
	}

	private writeImportProgress(
		id: string,
		cursor: number,
		counters: { imported: number; skipped: number; failed: number },
	): void {
		this.sql.exec(
			"UPDATE imports SET cursor = ?, imported = ?, skipped = ?, failed = ?, updated_at = ? WHERE id = ?",
			String(cursor),
			counters.imported,
			counters.skipped,
			counters.failed,
			Date.now(),
			id,
		);
	}

	/** Marks a job finished and drops the uploaded file: the messages keep their own raw copies. */
	private async finishImport(row: ImportRow, status: "done" | "failed", error: string | null = null): Promise<void> {
		this.sql.exec(
			"UPDATE imports SET status = ?, error = ?, updated_at = ? WHERE id = ?",
			status,
			error?.slice(0, 1000) ?? null,
			Date.now(),
			row.id,
		);
		// A restore's source is the snapshot itself; deleting it would destroy the backup.
		if (!row.restore_id) await this.env.BUCKET.delete(row.r2_key).catch((err) => console.warn("Import source cleanup failed", String(err)));
	}

	private ensureThread(id: string, subject: string): string {
		const exists = this.sql.exec("SELECT 1 FROM threads WHERE id = ? LIMIT 1", id).toArray().length > 0;
		if (!exists) {
			this.sql.exec(
				`INSERT INTO threads (id, subject, normalized_subject, snippet, participants, message_count, has_attachments, last_message_at)
				 VALUES (?, ?, ?, '', '[]', 0, 0, 0)`,
				id,
				subject,
				normalizeSubject(subject),
			);
		}
		return id;
	}

	/**
	 * Threads this message belongs to: the thread of a message it refers to, then the threads of
	 * replies to it that arrived first. More than one means those should become one conversation.
	 * `subjectFallback` allows the "Re: <same subject>" guess; imports turn it off.
	 */
	private findThreads(input: IngestInput, subjectFallback = true): string[] {
		const threads: string[] = [];
		const ids = [...new Set([input.inReplyTo, ...input.references].filter((x): x is string => !!x))].slice(-MAX_REFERENCES);
		if (ids.length) {
			const row = this.sql
				.exec<{ thread_id: string }>(
					`SELECT thread_id FROM messages WHERE message_id IN (${ids.map(() => "?").join(",")})
					 ORDER BY received_at DESC LIMIT 1`,
					...ids,
				)
				.toArray()[0];
			if (row) threads.push(row.thread_id);
		}

		// Replies to this message may have arrived first, naming it in In-Reply-To or References.
		if (input.messageId) {
			const rows = this.sql
				.exec<{ thread_id: string }>(
					`SELECT DISTINCT m.thread_id FROM message_refs r JOIN messages m ON m.id = r.message_id
					 WHERE r.ref = ? LIMIT 20`,
					input.messageId,
				)
				.toArray();
			for (const { thread_id } of rows) if (!threads.includes(thread_id)) threads.push(thread_id);
		}
		if (threads.length) return threads;

		// Some clients drop References; fall back to "Re: <same subject>" seen recently.
		if (!subjectFallback) return [];
		const normalized = normalizeSubject(input.subject);
		if (normalized && isReplySubject(input.subject)) {
			const row = this.sql
				.exec<{ id: string }>(
					`SELECT id FROM threads WHERE normalized_subject = ? AND last_message_at > ?
					 ORDER BY last_message_at DESC LIMIT 1`,
					normalized,
					input.receivedAt - SUBJECT_THREAD_WINDOW_MS,
				)
				.toArray()[0];
			if (row) return [row.id];
		}
		return [];
	}

	/** Moves every message of `from` into `into`; `from` disappears. Labels and counts follow. */
	private mergeThread(from: string, into: string): void {
		if (from === into) return;
		this.sql.exec("UPDATE messages SET thread_id = ? WHERE thread_id = ?", into, from);
		this.recomputeThread(from); // now empty: removes the thread, its labels and any snooze
	}

	private createThread(input: Pick<IngestInput, "subject">): string {
		const id = crypto.randomUUID();
		this.sql.exec(
			`INSERT INTO threads (id, subject, normalized_subject, snippet, participants, message_count, has_attachments, last_message_at)
			 VALUES (?, ?, ?, '', '[]', 0, 0, 0)`,
			id,
			input.subject,
			normalizeSubject(input.subject),
		);
		return id;
	}

	private insertMessage(threadId: string, input: IngestInput): void {
		const hasAttachments = input.attachments.some((a) => a.disposition === "attachment");
		// Bound the reference set once, before either copy is written. A References header can
		// hold hundreds of thousands of tokens, and each one becomes a retained row (plus its
		// index entry); threading only ever reads the last MAX_REFERENCES of them. inReplyTo is
		// appended last so the stored list keeps RFC 5322 oldest-to-newest order.
		const refs = [...new Set([...input.references, input.inReplyTo].filter((x): x is string => !!x))].slice(-MAX_REFERENCES);
		this.sql.exec(
			`INSERT INTO messages (id, thread_id, message_id, content_hash, in_reply_to, "references", from_address, from_name,
				"to", cc, bcc, reply_to, subject, snippet, text_body, html_body, html_key, raw_key, size,
				has_attachments, auth_results, sent_at, received_at, delivered_to)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			input.id,
			threadId,
			input.messageId,
			input.contentHash ?? null,
			input.inReplyTo,
			JSON.stringify(refs),
			input.from.address,
			input.from.name || null,
			JSON.stringify(input.to),
			JSON.stringify(input.cc),
			JSON.stringify(input.bcc),
			JSON.stringify(input.replyTo),
			input.subject,
			makeSnippet(input.text, input.html),
			input.text,
			input.html,
			input.htmlKey,
			input.rawKey,
			input.size,
			hasAttachments ? 1 : 0,
			input.authResults ? JSON.stringify(input.authResults) : null,
			input.sentAt,
			input.receivedAt,
			input.deliveredTo ?? null,
		);
		for (const ref of refs) this.sql.exec("INSERT OR IGNORE INTO message_refs (ref, message_id) VALUES (?, ?)", ref, input.id);
		const labelAddedAt = Date.now();
		for (const labelId of input.labelIds) {
			this.sql.exec(
				"INSERT OR IGNORE INTO message_labels (message_id, label_id, added_at) SELECT ?, id, ? FROM labels WHERE id = ?",
				input.id,
				// When the label was applied here, not when the mail first arrived: imported Trash/Spam
				// keeps its full 30 days instead of being purged on the next alarm.
				labelAddedAt,
				labelId,
			);
		}
		for (const a of input.attachments) {
			this.sql.exec(
				`INSERT INTO attachments (id, message_id, filename, mime_type, size, content_id, disposition, r2_key)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
				a.id,
				input.id,
				a.filename,
				a.mimeType,
				a.size,
				a.contentId,
				a.disposition,
				a.r2Key,
			);
		}
		// One filename re-index for the whole message, not one per attachment row.
		if (input.attachments.length) reindexFilenames(this.sql, input.id);
	}

	/** Whether any message in a conversation carries the MUTED label. */
	private isMuted(threadId: string): boolean {
		return (
			this.sql
				.exec(
					`SELECT 1 FROM message_labels ml JOIN messages m ON m.id = ml.message_id
					 WHERE m.thread_id = ? AND ml.label_id = 'MUTED' LIMIT 1`,
					threadId,
				)
				.toArray().length > 0
		);
	}

	/**
	 * Recomputes a thread's list-view fields and labels from its messages,
	 * and deletes the thread once it has none left (a discarded draft).
	 */
	private recomputeThread(threadId: string): void {
		const messages = this.sql
			.exec<{ from_address: string; from_name: string | null; snippet: string; subject: string; sent_at: number; received_at: number; has_attachments: number }>(
				`SELECT from_address, from_name, snippet, subject, sent_at, received_at, has_attachments FROM messages WHERE thread_id = ?
				 ORDER BY received_at, sent_at`,
				threadId,
			)
			.toArray();
		const latest = messages.at(-1);
		const first = messages.reduce<(typeof messages)[number] | undefined>((a, m) => (!a || m.sent_at < a.sent_at ? m : a), undefined);
		if (!latest || !first) {
			this.sql.exec("DELETE FROM snoozes WHERE thread_id = ?", threadId);
			this.sql.exec("DELETE FROM thread_labels WHERE thread_id = ?", threadId);
			this.sql.exec("DELETE FROM thread_notes WHERE thread_id = ?", threadId);
			this.sql.exec("DELETE FROM threads WHERE id = ?", threadId);
			return;
		}

		const participants: EmailAddress[] = [];
		for (const m of messages) {
			if (m.from_address && !participants.some((p) => p.address === m.from_address)) {
				participants.push({ name: m.from_name ?? "", address: m.from_address });
			}
		}
		this.sql.exec(
			`UPDATE threads SET subject = ?, normalized_subject = ?, snippet = ?, participants = ?, message_count = ?,
				has_attachments = ?, last_message_at = ?
			 WHERE id = ?`,
			// Like Gmail, a conversation is named after its first message, even if a reply arrived first.
			first.subject,
			normalizeSubject(first.subject),
			latest.snippet,
			JSON.stringify(participants.slice(0, MAX_PARTICIPANTS)),
			messages.length,
			messages.some((m) => m.has_attachments) ? 1 : 0,
			latest.received_at,
			threadId,
		);
		this.refreshThreadLabels(threadId);
	}

	/** A thread carries every label any of its messages carries. */
	private refreshThreadLabels(threadId: string): void {
		this.sql.exec("DELETE FROM thread_labels WHERE thread_id = ?", threadId);
		this.sql.exec(
			`INSERT INTO thread_labels (thread_id, label_id, last_message_at)
			 SELECT DISTINCT m.thread_id, ml.label_id, t.last_message_at
			 FROM message_labels ml
			 JOIN messages m ON m.id = ml.message_id
			 JOIN threads t ON t.id = m.thread_id
			 WHERE m.thread_id = ?`,
			threadId,
		);
		// A screened message can join a conversation that already has visible mail
		// (for example a stranger replying inside an existing thread). Its quarantine
		// labels must not hide the whole conversation from All Mail, search or its
		// folder, so keep only labels a non-screened message also carries.
		this.sql.exec(
			`DELETE FROM thread_labels
			 WHERE thread_id = ?1
			   AND label_id IN ('SCREENER', 'SPAM')
			   AND EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = ?1 AND m.screened_at IS NULL)
			   AND NOT EXISTS (
					SELECT 1 FROM message_labels ml
					JOIN messages m ON m.id = ml.message_id
					WHERE m.thread_id = ?1 AND m.screened_at IS NULL AND ml.label_id = thread_labels.label_id
			   )`,
			threadId,
		);
	}

	// ---- Snapshots and restores --------------------------------------------

	/**
	 * Writes one self-contained snapshot: the messages as an mbox (labels ride in
	 * `X-Mailbox-Labels`) and a manifest with the settings and organising rules.
	 * The registry alarm supplies the R2 keys and records the result.
	 */
	async createBackup(input: {
		backupId: string;
		createdAt: number;
		manifestKey: string;
		mboxKey: string;
	}): Promise<{ messageCount: number; sizeBytes: number }> {
		const own = await this.ownAddresses();
		if (!own) throw new Error("Mailbox not found");
		// A backup is a consistent point: new mail that arrives while the mbox is
		// streamed has a higher rowid and is left for the next snapshot.
		const cutoff = this.sql.exec<{ r: number | null }>("SELECT MAX(rowid) AS r FROM messages").one().r ?? 0;
		const messageCount = this.sql
			.exec<{ n: number }>(
				`SELECT COUNT(*) AS n FROM messages m
				 WHERE m.rowid <= ?
				   AND NOT EXISTS (SELECT 1 FROM message_labels ml WHERE ml.message_id = m.id AND ml.label_id IN ('DRAFT', 'OUTBOX'))`,
				cutoff,
			)
			.one().n;
		const labels = this.sql
			.exec<{ id: string; name: string; color: string | null }>(
				"SELECT id, name, color FROM labels WHERE type = 'user' ORDER BY name COLLATE NOCASE",
			)
			.toArray()
			.map((row) => ({ id: row.id, name: row.name, color: row.color }));
		const contacts = (await this.listSavedContacts()).map((contact) => ({
			name: contact.name,
			emails: contact.emails,
			phone: contact.phone,
			company: contact.company,
			notes: contact.notes,
		}));
		const groups = (
			await Promise.all((await this.listContactGroups("", 1000)).map((summary) => this.getContactGroup(summary.id)))
		)
			.filter((group): group is ContactGroup => !!group)
			.map((group) => ({ name: group.name, members: group.members }));
		const userIdentities = this.sql
			.exec<{ user_email: string; signature: string; default_from: string | null; alias_identities: string }>(
				"SELECT user_email, signature, default_from, alias_identities FROM user_identity ORDER BY user_email",
			)
			.toArray()
			.map((row) => {
				let aliasIdentities: Record<string, AliasIdentity> = {};
				try {
					const parsed = JSON.parse(row.alias_identities) as unknown;
					if (parsed && typeof parsed === "object") aliasIdentities = parsed as Record<string, AliasIdentity>;
				} catch {
					// A damaged row restores as an empty identity.
				}
				return { email: row.user_email, signature: row.signature, defaultFrom: row.default_from, aliasIdentities };
			});
		const manifest: MailboxBackupManifest = {
			format: MAILBOX_BACKUP_FORMAT,
			version: 1,
			backupId: input.backupId,
			mailbox: { id: this.ctx.id.name ?? "", address: own.address, displayName: own.displayName, domain: domainOf(own.address) },
			createdAt: input.createdAt,
			messages: messageCount,
			settings: await this.getSettings(),
			labels,
			filters: await this.listFilters(),
			blockedSenders: await this.listBlockedSenders(),
			contacts,
			groups,
			userIdentities,
		};
		const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
		await this.env.BUCKET.put(input.manifestKey, manifestBytes, {
			httpMetadata: { contentType: "application/json; charset=utf-8" },
		});
		await putStream(
			this.env.BUCKET,
			input.mboxKey,
			exportMbox(this.env.BUCKET, {
				exportPage: (cursor, limit) => this.exportPage(cursor, limit, undefined, cutoff),
			}),
			{ httpMetadata: { contentType: "application/mbox" } },
		);
		const head = await this.env.BUCKET.head(input.mboxKey);
		return { messageCount, sizeBytes: head?.size ?? 0 };
	}

	/**
	 * Starts a restore as an ordinary mbox import whose source is the snapshot.
	 * The mbox is never deleted when the job finishes; only its manifest is
	 * applied after the last message lands.
	 */
	async startRestore(input: {
		backupId: string;
		manifestKey: string;
		mboxKey: string;
		size: number;
		metadata: boolean;
		createdAt: number;
	}): Promise<Result<ImportJob>> {
		const running = this.sql
			.exec("SELECT 1 FROM imports WHERE restore_id IS NOT NULL AND status IN ('queued', 'running') LIMIT 1")
			.toArray()[0];
		if (running) return fail("conflict", "A restore is already running for this mailbox");
		const id = crypto.randomUUID();
		const now = Date.now();
		this.sql.exec(
			`INSERT INTO imports (id, kind, filename, r2_key, size, status, cursor, imported, skipped, failed, error,
				restore_id, restore_manifest_key, restore_metadata, created_at, updated_at)
			 VALUES (?, 'mbox', ?, ?, ?, 'queued', NULL, 0, 0, 0, NULL, ?, ?, ?, ?, ?)`,
			id,
			`backup-${new Date(input.createdAt).toISOString().slice(0, 10)}.mbox`,
			input.mboxKey,
			input.size,
			input.backupId,
			input.manifestKey,
			input.metadata ? 1 : 0,
			now,
			now,
		);
		await this.scheduleAlarm();
		return ok(toImportJob(this.importRow(id)!));
	}

	/** The restore manifest, or null when it is missing or for another snapshot. */
	private async readRestoreManifest(key: string, backupId: string): Promise<MailboxBackupManifest | null> {
		const object = await this.env.BUCKET.get(key);
		if (!object) return null;
		const manifest = (await object.json()) as MailboxBackupManifest;
		if (manifest?.format !== MAILBOX_BACKUP_FORMAT || manifest.version !== 1 || manifest.backupId !== backupId) return null;
		return manifest;
	}

	/**
	 * Puts a snapshot's settings and organising rules back: user labels (with
	 * their colours), filters (with label IDs remapped), blocked senders, saved
	 * contacts and mailbox settings. Existing entries are kept; duplicates are
	 * skipped, so running a restore twice changes nothing extra.
	 */
	private async applyRestoreMetadata(manifest: MailboxBackupManifest): Promise<void> {
		const oldToNew = new Map<string, string>();
		for (const label of manifest.labels ?? []) {
			const id = this.ensureImportLabel(label.name);
			if (!id) continue;
			oldToNew.set(label.id, id);
			this.sql.exec("UPDATE labels SET color = ? WHERE id = ?", label.color, id);
		}

		const existing = await this.listFilters();
		const signature = (query: string, actions: FilterActions) => {
			const sorted = Object.entries(actions).sort(([a], [b]) => a.localeCompare(b));
			return `${query.trim()}\u0000${JSON.stringify(sorted)}`;
		};
		const seen = new Set(existing.map((filter) => signature(filter.query, filter.actions)));
		for (const filter of manifest.filters ?? []) {
			const actions: FilterActions = {
				...filter.actions,
				labelId: filter.actions.labelId ? (oldToNew.get(filter.actions.labelId) ?? null) : null,
			};
			const key = signature(filter.query, actions);
			if (seen.has(key)) continue;
			const created = await this.createFilter(filter.query, actions, false);
			if (created.ok) {
				seen.add(key);
				if (filter.enabled === false) this.sql.exec("UPDATE filters SET enabled = 0 WHERE id = ?", created.value.filter.id);
			}
		}

		for (const sender of manifest.blockedSenders ?? []) await this.blockSender(sender.value);
		const cards: VCardContact[] = (manifest.contacts ?? []).map((contact) => ({
			name: contact.name ?? "",
			emails: contact.emails ?? [],
			phone: contact.phone ?? "",
			company: contact.company ?? "",
			notes: contact.notes ?? "",
			groups: [],
		}));
		if (cards.length) await this.importContacts(cards);
		if (manifest.groups?.length) this.restoreContactGroups(manifest.groups);
		for (const identity of manifest.userIdentities ?? []) {
			this.sql.exec(
				"INSERT OR REPLACE INTO user_identity (user_email, signature, default_from, alias_identities, updated_at) VALUES (?, ?, ?, ?, ?)",
				normalizeAddress(identity.email),
				identity.signature ?? "",
				identity.defaultFrom ?? null,
				JSON.stringify(identity.aliasIdentities ?? {}),
				Date.now(),
			);
		}
		if (manifest.settings) await this.updateSettings(manifest.settings);
	}

	/** Finishes an mbox job, applying a restore manifest first when there is one. */
	private async finishMboxJob(row: ImportRow): Promise<void> {
		if (!row.restore_manifest_key) {
			await this.finishImport(row, "done");
			return;
		}
		try {
			const manifest = await this.readRestoreManifest(row.restore_manifest_key, row.restore_id ?? "");
			if (!manifest) throw new Error("The backup manifest is missing or damaged");
			if (row.restore_metadata) await this.applyRestoreMetadata(manifest);
			await this.finishImport(row, "done");
		} catch (err) {
			console.warn("Restore metadata failed", row.id, String(err));
			await this.finishImport(row, "failed", `The messages were restored, but the rest failed: ${errorText(err)}`);
		}
	}

	// ---- Reading -----------------------------------------------------------

	async listLabels(): Promise<Label[]> {
		// A thread counts towards a label unless it's hidden there (see hiddenLabelsFor).
		// Screened mail is counted only under SCREENER; Trash still counts everything trashed.
		const visible = `NOT EXISTS (
			SELECT 1 FROM thread_labels x WHERE x.thread_id = tl.thread_id AND (
				(l.id = 'SCREENER' AND x.label_id IN ('TRASH', 'SPAM'))
				OR (l.id = 'SPAM' AND x.label_id IN ('TRASH', 'SCREENER'))
				OR (l.id NOT IN ('TRASH', 'SPAM', 'SCREENER') AND x.label_id IN ('TRASH', 'SPAM', 'SCREENER'))))`;
		// A parent also counts conversations on its nested labels; distinct, so a thread
		// carrying both Work and Work/Clients is counted once.
		const nested = `(c.id = l.id OR (c.type = 'user' AND substr(lower(c.name), 1, length(lower(l.name)) + 1) = lower(l.name) || '/'))`;
		return this.sql
			.exec<{
				id: string;
				name: string;
				type: "system" | "user";
				color: string | null;
				total: number;
				unread: number;
				rollup_total: number;
				rollup_unread: number;
			}>(
				`SELECT l.id, l.name, l.type, l.color,
					(SELECT COUNT(*) FROM thread_labels tl WHERE tl.label_id = l.id AND ${visible}) AS total,
					(SELECT COUNT(*) FROM thread_labels tl
					 JOIN thread_labels u ON u.thread_id = tl.thread_id AND u.label_id = 'UNREAD'
					 WHERE tl.label_id = l.id AND ${visible}) AS unread,
					(SELECT COUNT(*) FROM (
						SELECT DISTINCT tl.thread_id FROM thread_labels tl JOIN labels c ON c.id = tl.label_id
						WHERE ${nested} AND ${visible}
					)) AS rollup_total,
					(SELECT COUNT(*) FROM (
						SELECT DISTINCT tl.thread_id FROM thread_labels tl JOIN labels c ON c.id = tl.label_id
						JOIN thread_labels u ON u.thread_id = tl.thread_id AND u.label_id = 'UNREAD'
						WHERE ${nested} AND ${visible}
					)) AS rollup_unread
				 FROM labels l
				 ORDER BY l.type, l.name COLLATE NOCASE`,
			)
			.toArray()
			.map((row) => ({
				id: row.id,
				name: row.name,
				type: row.type,
				color: row.color,
				total: row.total,
				unread: row.unread,
				rollupTotal: row.type === "user" ? row.rollup_total : row.total,
				rollupUnread: row.type === "user" ? row.rollup_unread : row.unread,
			}));
	}

	async listThreads(opts: { labelId: string; cursor?: string; limit: number; viewer?: string }): Promise<ThreadPage> {
		const cursor = decodeCursor(opts.cursor);
		const cursorArgs = [cursor?.at ?? null, cursor?.at ?? null, cursor?.at ?? null, cursor?.id ?? null];
		const rows =
			opts.labelId === ALL_MAIL
				? this.sql
						.exec<ThreadRow>(
							`SELECT ${THREAD_COLUMNS} FROM threads t
							 WHERE (? IS NULL OR t.last_message_at < ? OR (t.last_message_at = ? AND t.id < ?))
							   AND NOT EXISTS (SELECT 1 FROM thread_labels x WHERE x.thread_id = t.id AND x.label_id IN ('TRASH', 'SPAM', 'SCREENER'))
							 ORDER BY t.last_message_at DESC, t.id DESC
							 LIMIT ?`,
							...cursorArgs,
							opts.limit + 1,
						)
						.toArray()
				: opts.labelId === ASSIGNED_MAIL
					? this.sql
							.exec<ThreadRow>(
								`SELECT ${THREAD_COLUMNS} FROM threads t
								 WHERE t.assigned_to = ?
								   AND (? IS NULL OR t.last_message_at < ? OR (t.last_message_at = ? AND t.id < ?))
								   AND NOT EXISTS (SELECT 1 FROM thread_labels x WHERE x.thread_id = t.id AND x.label_id IN ('TRASH', 'SPAM', 'SCREENER'))
								 ORDER BY t.last_message_at DESC, t.id DESC
								 LIMIT ?`,
								normalizeAddress(opts.viewer ?? ""),
								...cursorArgs,
								opts.limit + 1,
							)
							.toArray()
					: this.sql
							.exec<ThreadRow>(
								`SELECT ${THREAD_COLUMNS}
								 FROM thread_labels tl JOIN threads t ON t.id = tl.thread_id
								 WHERE tl.label_id = ?
								   AND (? IS NULL OR tl.last_message_at < ? OR (tl.last_message_at = ? AND tl.thread_id < ?))
								   AND NOT EXISTS (SELECT 1 FROM thread_labels x
								                   WHERE x.thread_id = tl.thread_id AND x.label_id IN (SELECT value FROM json_each(?)))
								 ORDER BY tl.last_message_at DESC, tl.thread_id DESC
								 LIMIT ?`,
								opts.labelId,
								...cursorArgs,
								JSON.stringify(hiddenLabelsFor(opts.labelId)),
								opts.limit + 1,
							)
							.toArray();
		const page = rows.slice(0, opts.limit);
		const last = page.at(-1);
		return {
			threads: page.map(toThreadSummary),
			nextCursor: rows.length > opts.limit && last ? encodeCursor(last) : null,
		};
	}

	/**
	 * Threads with at least one message matching a Gmail-style query, newest
	 * first. Trash and Spam are left out unless the query asks for them.
	 */
	async search(opts: { query: string; cursor?: string; limit: number; tzOffsetMinutes: number; viewer?: string }): Promise<Result<ThreadPage>> {
		const parsed = parseSearch(opts.query);
		if (!parsed.length) return ok({ threads: [], nextCursor: null });
		const labels = this.sql.exec<{ id: string; name: string }>("SELECT id, name FROM labels WHERE type = 'user'").toArray();
		const compiled = compileSearch(parsed, {
			labels,
			now: Date.now(),
			tzOffsetMinutes: opts.tzOffsetMinutes,
			viewer: normalizeAddress(opts.viewer ?? ""),
		});

		// Search conditions use numbered parameters (?1, ?2, …); continue the numbering here.
		const params: (string | number | null)[] = [...compiled.params];
		const bind = (v: string | number | null) => {
			params.push(v);
			return `?${params.length}`;
		};
		const clauses: string[] = [];
		if (compiled.scope === "ALL") {
			clauses.push("NOT EXISTS (SELECT 1 FROM thread_labels x WHERE x.thread_id = t.id AND x.label_id IN ('TRASH', 'SPAM', 'SCREENER'))");
		} else if (compiled.scope !== "ANYWHERE") {
			clauses.push(`EXISTS (SELECT 1 FROM thread_labels x WHERE x.thread_id = t.id AND x.label_id = ${bind(compiled.scope)})`);
			const hidden = hiddenLabelsFor(compiled.scope);
			if (hidden.length) {
				clauses.push(
					`NOT EXISTS (SELECT 1 FROM thread_labels x WHERE x.thread_id = t.id AND x.label_id IN (SELECT value FROM json_each(${bind(JSON.stringify(hidden))})))`,
				);
			}
		}
		if (compiled.where) clauses.push(`t.id IN (SELECT m.thread_id FROM messages m WHERE ${compiled.where})`);
		const cursor = decodeCursor(opts.cursor);
		if (cursor) {
			const at = bind(cursor.at);
			clauses.push(`(t.last_message_at < ${at} OR (t.last_message_at = ${at} AND t.id < ${bind(cursor.id)}))`);
		}

		let rows: ThreadRow[];
		try {
			rows = this.sql
				.exec<ThreadRow>(
					`SELECT ${THREAD_COLUMNS} FROM threads t
					 ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
					 ORDER BY t.last_message_at DESC, t.id DESC
					 LIMIT ${bind(opts.limit + 1)}`,
					...params,
				)
				.toArray();
		} catch (err) {
			console.warn("Search failed", { query: opts.query, err: String(err) });
			return fail("invalid", "Couldn't understand that search");
		}
		const page = rows.slice(0, opts.limit);
		const last = page.at(-1);
		return ok({ threads: page.map(toThreadSummary), nextCursor: rows.length > opts.limit && last ? encodeCursor(last) : null });
	}

	// ---- Screener -----------------------------------------------------------

	/** First-time senders with mail waiting in the Screener, newest first. */
	async listScreener(): Promise<ScreenerSender[]> {
		const rows = this.sql
			.exec<{
				sender: string;
				name: string | null;
				count: number;
				latest_subject: string | null;
				latest_at: number;
				first_at: number;
				has_attachments: number;
			}>(
				`SELECT m.from_address AS sender,
					COUNT(*) AS count,
					MIN(m.received_at) AS first_at,
					MAX(m.received_at) AS latest_at,
					MAX(m.has_attachments) AS has_attachments,
					(SELECT m2.from_name FROM messages m2
					  JOIN message_labels ml2 ON ml2.message_id = m2.id AND ml2.label_id = 'SCREENER'
					 WHERE m2.from_address = m.from_address
					   AND NOT EXISTS (SELECT 1 FROM message_labels x WHERE x.message_id = m2.id AND x.label_id IN ('TRASH', 'SPAM'))
					 ORDER BY m2.received_at DESC LIMIT 1) AS name,
					(SELECT m3.subject FROM messages m3
					  JOIN message_labels ml3 ON ml3.message_id = m3.id AND ml3.label_id = 'SCREENER'
					 WHERE m3.from_address = m.from_address
					   AND NOT EXISTS (SELECT 1 FROM message_labels x WHERE x.message_id = m3.id AND x.label_id IN ('TRASH', 'SPAM'))
					 ORDER BY m3.received_at DESC LIMIT 1) AS latest_subject
				 FROM messages m JOIN message_labels ml ON ml.message_id = m.id AND ml.label_id = 'SCREENER'
				 WHERE NOT EXISTS (SELECT 1 FROM message_labels x WHERE x.message_id = m.id AND x.label_id IN ('TRASH', 'SPAM'))
				 GROUP BY m.from_address
				 ORDER BY latest_at DESC, sender`,
			)
			.toArray();
		return rows.map((row) => ({
			sender: row.sender,
			name: row.name ?? "",
			count: row.count,
			latestSubject: row.latest_subject ?? "",
			latestAt: row.latest_at,
			firstAt: row.first_at,
			hasAttachments: !!row.has_attachments,
		}));
	}

	/** The Screener conversations from one sender, newest first. */
	async getScreenerThreads(rawSender: string, limit = 100): Promise<ThreadPage> {
		const sender = normalizeAddress(rawSender);
		if (!isValidAddress(sender)) return { threads: [], nextCursor: null };
		const rows = this.sql
			.exec<ThreadRow>(
				`SELECT ${THREAD_COLUMNS} FROM threads t
				 WHERE EXISTS (SELECT 1 FROM messages m
				               JOIN message_labels ml ON ml.message_id = m.id AND ml.label_id = 'SCREENER'
				               WHERE m.thread_id = t.id AND m.from_address = ?1)
				   AND NOT EXISTS (SELECT 1 FROM thread_labels x WHERE x.thread_id = t.id AND x.label_id IN ('TRASH', 'SPAM'))
				 ORDER BY t.last_message_at DESC, t.id DESC
				 LIMIT ?2`,
				sender,
				Math.min(Math.max(Math.trunc(limit) || 100, 1), 200),
			)
			.toArray();
		return { threads: rows.map(toThreadSummary), nextCursor: null };
	}

	/**
	 * Allow or block a Screener sender. Allow moves their screened mail to the
	 * Inbox and lifts any blocked-sender entry; block moves it to Spam and adds
	 * the address to the blocked list, so future mail is filed as Spam as usual.
	 */
	async screenerAction(rawSender: string, action: ScreenerAction): Promise<Result<ScreenerActionResult>> {
		const sender = normalizeAddress(rawSender);
		if (!isValidAddress(sender)) return fail("invalid", "Enter a valid email address");
		const now = Date.now();
		const result = this.ctx.storage.transactionSync(() => {
			this.sql.exec(
				`INSERT INTO screener_senders (address, state, created_at) VALUES (?, ?, ?)
				 ON CONFLICT (address) DO UPDATE SET state = excluded.state`,
				sender,
				action === "allow" ? "allowed" : "blocked",
				now,
			);
			if (action === "allow") {
				this.sql.exec("DELETE FROM blocked_senders WHERE kind = 'address' AND value = ?", sender);
			} else {
				this.sql.exec(
					"INSERT OR IGNORE INTO blocked_senders (id, kind, value, created_at) VALUES (?, 'address', ?, ?)",
					crypto.randomUUID(),
					sender,
					now,
				);
			}

			const messages = this.sql
				.exec<{ id: string; thread_id: string }>(
					`SELECT m.id, m.thread_id FROM messages m
					  JOIN message_labels ml ON ml.message_id = m.id AND ml.label_id = 'SCREENER'
					 WHERE m.from_address = ?`,
					sender,
				)
				.toArray();
			const threadIds = new Set<string>();
			for (const message of messages) {
				this.sql.exec("DELETE FROM message_labels WHERE message_id = ? AND label_id = 'SCREENER'", message.id);
				if (action === "allow") {
					this.sql.exec(
						"INSERT OR IGNORE INTO message_labels (message_id, label_id, added_at) VALUES (?, 'INBOX', ?)",
						message.id,
						now,
					);
				} else {
					this.sql.exec("DELETE FROM message_labels WHERE message_id = ? AND label_id = 'INBOX'", message.id);
					this.sql.exec(
						"INSERT OR IGNORE INTO message_labels (message_id, label_id, added_at) VALUES (?, 'SPAM', ?)",
						message.id,
						now,
					);
					// The backlog shows the same blocked-sender warning as mail that arrives later.
					this.sql.exec(
						"UPDATE messages SET spam_signals = ? WHERE id = ?",
						JSON.stringify({ blocked: true, authentication: false, reasons: ["You blocked this sender"] }),
						message.id,
					);
				}
				threadIds.add(message.thread_id);
			}
			for (const id of threadIds) this.refreshThreadLabels(id);
			return { moved: messages.length, threadIds: [...threadIds] };
		});
		// Moving mail to Spam starts the 30-day clock.
		await this.scheduleAlarm();
		if (result.threadIds.length) this.broadcast({ type: "threads.changed", threadIds: result.threadIds });
		return ok({ moved: result.moved });
	}

	/** The conversation a message belongs to, or null if there's no such message. */
	async threadIdOf(messageId: string): Promise<string | null> {
		return this.sql.exec<{ thread_id: string }>("SELECT thread_id FROM messages WHERE id = ?", messageId).toArray()[0]?.thread_id ?? null;
	}

	/**
	 * One page of a conversation, newest first in the query and oldest first in
	 * the result. `before` (from `earlierCursor`) asks for the page before the
	 * oldest loaded message, so a very long thread never loads all bodies at once.
	 */
	async getThread(threadId: string, before?: string): Promise<ThreadDetail | null> {
		const thread = this.sql.exec<ThreadRow>(`SELECT ${THREAD_COLUMNS} FROM threads t WHERE t.id = ?`, threadId).toArray()[0];
		if (!thread) return null;

		const cursor = decodeMessageCursor(before);
		const cursorArgs = cursor ? [cursor.sentAt, cursor.sentAt, cursor.receivedAt, cursor.receivedAt, cursor.id] : [];
		const rows = this.sql
			.exec<MessageRow>(
				`SELECT m.id, m.thread_id, m.message_id, m.from_address, m.from_name, m."to", m.cc, m.bcc, m.reply_to,
					m.subject, m.snippet, m.text_body, m.html_body, m.html_key, m.auth_results, m.spam_signals, m.sent_at, m.received_at,
					m.track_opens, m.tracking_origin,
					o.open_count, o.first_opened_at, o.last_opened_at,
					m.raw_key IS NOT NULL AS has_raw, m.delivery_status, m.delivered_to,
					(SELECT group_concat(label_id) FROM message_labels WHERE message_id = m.id) AS label_ids
				 FROM messages m
				 LEFT JOIN message_opens o ON o.message_id = m.id
				 WHERE m.thread_id = ?
				   ${
						cursor
							? "AND (m.sent_at < ? OR (m.sent_at = ? AND (m.received_at < ? OR (m.received_at = ? AND m.id < ?))))"
							: ""
					}
				 ORDER BY m.sent_at DESC, m.received_at DESC, m.id DESC
				 LIMIT ?`,
				threadId,
				...cursorArgs,
				THREAD_PAGE + 1,
			)
			.toArray();
		const page = rows.slice(0, THREAD_PAGE).reverse();
		const earliest = page[0];
		const earlierCursor = rows.length > THREAD_PAGE && earliest ? encodeMessageCursor(earliest) : null;
		const attachments = page.length
			? this.sql
					.exec<AttachmentRow>(
						"SELECT a.* FROM attachments a WHERE a.message_id IN (SELECT value FROM json_each(?)) ORDER BY a.rowid",
						JSON.stringify(page.map((m) => m.id)),
					)
					.toArray()
			: [];
		const engagement = this.deliveryEngagement(threadId);
		const notes = this.sql
			.exec<{ id: string; thread_id: string; author: string; body: string; mentions: string; created_at: number }>(
				"SELECT id, thread_id, author, body, mentions, created_at FROM thread_notes WHERE thread_id = ? ORDER BY created_at, id",
				threadId,
			)
			.toArray()
			.map((note): ThreadNote => ({
				id: note.id,
				threadId: note.thread_id,
				author: note.author,
				body: note.body,
				mentions: parseMentions(note.mentions),
				createdAt: note.created_at,
			}));

		const messages = await Promise.all(
			page.map(async (m): Promise<MessageDetail> => {
				let html = m.html_body;
				if (!html && m.html_key) html = (await (await this.env.BUCKET.get(m.html_key))?.text()) ?? null;
				const labelIds = m.label_ids ? m.label_ids.split(",").sort() : [];
				return {
					id: m.id,
					threadId: m.thread_id,
					messageId: m.message_id,
					from: { name: m.from_name ?? "", address: m.from_address },
					to: JSON.parse(m.to),
					cc: JSON.parse(m.cc),
					bcc: JSON.parse(m.bcc),
					replyTo: JSON.parse(m.reply_to),
					subject: m.subject,
					snippet: m.snippet,
					sentAt: m.sent_at,
					receivedAt: m.received_at,
					text: m.text_body,
					html,
					labelIds,
					attachments: attachments
						.filter((a) => a.message_id === m.id)
						.map((a) => ({
							id: a.id,
							filename: a.filename,
							mimeType: a.mime_type,
							size: a.size,
							contentId: a.content_id,
							disposition: a.disposition,
						})),
					authResults: m.auth_results ? JSON.parse(m.auth_results) : null,
					spamSignals: m.spam_signals ? (JSON.parse(m.spam_signals) as SpamSignals) : null,
					openTracking:
						m.tracking_origin && labelIds.includes(SystemLabel.SENT)
							? { opens: m.open_count ?? 0, firstOpenedAt: m.first_opened_at, lastOpenedAt: m.last_opened_at }
							: null,
					delivery: labelIds.includes(SystemLabel.SENT)
						? {
								status: (m.delivery_status as DeliveryStatus | null) ?? null,
								opened: engagement.get(m.id)?.opened ?? false,
								clicked: engagement.get(m.id)?.clicked ?? false,
							}
						: null,
					deliveredTo: m.delivered_to,
					hasRaw: !!m.has_raw,
				};
			}),
		);
		return { thread: toThreadSummary(thread), messages, earlierCursor, notes };
	}

	// ---- Team triage ---------------------------------------------------------

	/**
	 * Gives a conversation to a member, or takes it back with `to: null`. The API
	 * has already checked that the target can work in this mailbox; here it only
	 * has to exist and belong to the mailbox.
	 */
	async assignThread(threadId: string, to: string | null, actor: string): Promise<Result<AssignThreadResult>> {
		const thread = this.sql
			.exec<{ id: string; subject: string; assigned_to: string | null }>(
				"SELECT id, subject, assigned_to FROM threads WHERE id = ?",
				threadId,
			)
			.toArray()[0];
		if (!thread) return fail("not_found", "Conversation not found");
		const assignee = to === null ? null : normalizeAddress(to);
		const by = normalizeAddress(actor);
		this.sql.exec(
			"UPDATE threads SET assigned_to = ?, assigned_at = ?, assigned_by = ? WHERE id = ?",
			assignee,
			assignee === null ? null : Date.now(),
			assignee === null ? null : by,
			threadId,
		);
		this.broadcast({ type: "threads.changed", threadIds: [threadId] });
		// The new owner hears about it; taking your own conversation, or moving it
		// between two other people, does not need a notification.
		if (assignee !== null && assignee !== by && assignee !== thread.assigned_to) {
			await this.announceAssignment({ threadId, subject: thread.subject ?? "", to: assignee, by });
		}
		return ok({ threadId, assignedTo: assignee });
	}

	/**
	 * Tells the mailbox socket, and the new owner's browsers, that a conversation
	 * was assigned. `by` is null when a filter did it, so nobody is named.
	 */
	private async announceAssignment(info: { threadId: string; subject: string; to: string; by?: string | null }): Promise<void> {
		this.broadcast({ type: "thread.assigned", threadId: info.threadId, subject: info.subject, to: info.to, by: info.by ?? "filter" });
		const mailboxId = this.ctx.id.name;
		const own = mailboxId ? await this.ownAddresses() : null;
		if (!mailboxId || !own) return;
		await notifyAssignment(
			this.env,
			{ id: mailboxId, address: own.address },
			{ threadId: info.threadId, subject: info.subject, by: info.by ?? "filter", automatic: !info.by },
			info.to,
		);
	}

	/** Adds a plain-text internal note for the mailbox's owners and members. */
	async addThreadNote(threadId: string, author: string, body: string, mentions: string[] = []): Promise<Result<ThreadNote>> {
		const text = body.trim();
		if (!text) return fail("invalid", "A note can't be empty");
		if (text.length > THREAD_NOTE_MAX_LENGTH) return fail("invalid", `A note can be at most ${THREAD_NOTE_MAX_LENGTH} characters`);
		const thread = this.sql
			.exec<{ id: string; subject: string }>("SELECT id, subject FROM threads WHERE id = ?", threadId)
			.toArray()[0];
		if (!thread) return fail("not_found", "Conversation not found");
		const count = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM thread_notes WHERE thread_id = ?", threadId).one().n;
		if (count >= THREAD_NOTES_MAX) return fail("conflict", `A conversation can hold at most ${THREAD_NOTES_MAX} notes`);
		const named = [...new Set(mentions.map((address) => normalizeAddress(address)).filter(Boolean))].slice(0, THREAD_MENTIONS_MAX);
		const me = normalizeAddress(author);
		const note: ThreadNote = {
			id: `note_${crypto.randomUUID()}`,
			threadId,
			author: me,
			body: text,
			mentions: named,
			createdAt: Date.now(),
		};
		this.sql.exec(
			"INSERT INTO thread_notes (id, thread_id, author, body, mentions, created_at) VALUES (?, ?, ?, ?, ?, ?)",
			note.id,
			note.threadId,
			note.author,
			note.body,
			JSON.stringify(note.mentions),
			note.createdAt,
		);
		this.broadcast({ type: "threads.changed", threadIds: [threadId] });
		const recipients = named.filter((address) => address !== me);
		if (recipients.length) {
			this.broadcast({ type: "thread.mentioned", threadId, subject: thread.subject ?? "", to: recipients, by: me });
			const mailboxId = this.ctx.id.name;
			const own = await this.ownAddresses();
			if (mailboxId && own) {
				await notifyMention(
					this.env,
					{ id: mailboxId, address: own.address },
					{ threadId, subject: thread.subject ?? "", by: me, note: note.body },
					recipients,
				);
			}
		}
		return ok(note);
	}

	/** Deletes a note; only its author or a mailbox owner may (`moderate`). */
	async deleteThreadNote(threadId: string, noteId: string, actor: string, moderate: boolean): Promise<Result<null>> {
		const note = this.sql
			.exec<{ id: string; author: string }>("SELECT id, author FROM thread_notes WHERE id = ? AND thread_id = ?", noteId, threadId)
			.toArray()[0];
		if (!note) return fail("not_found", "Note not found");
		if (!moderate && note.author !== normalizeAddress(actor)) return fail("forbidden", "You can only delete your own notes");
		this.sql.exec("DELETE FROM thread_notes WHERE id = ?", noteId);
		this.broadcast({ type: "threads.changed", threadIds: [threadId] });
		return ok(null);
	}

	/** Clears work assigned to someone who has left; returns the affected conversations. */
	async clearAssignments(address: string): Promise<string[]> {
		const wanted = normalizeAddress(address);
		const rows = this.sql.exec<{ id: string }>("SELECT id FROM threads WHERE assigned_to = ?", wanted).toArray();
		if (!rows.length) return [];
		this.sql.exec("UPDATE threads SET assigned_to = NULL, assigned_at = NULL, assigned_by = NULL WHERE assigned_to = ?", wanted);
		const ids = rows.map((row) => row.id);
		this.broadcast({ type: "threads.changed", threadIds: ids });
		return ids;
	}

	/**
	 * Stops a member's filters from outliving their access: rules they authored
	 * are paused and lose every externally directed action (forwarding and
	 * routing), and any rule routing mail to them no longer does.
	 */
	async clearFilterAssignments(address: string): Promise<number> {
		const wanted = normalizeAddress(address);
		const rows = this.sql
			.exec<{ id: string; actions: string; created_by: string | null }>("SELECT id, actions, created_by FROM filters")
			.toArray();
		let changed = 0;
		for (const row of rows) {
			const actions = normalizeFilterActions(JSON.parse(row.actions));
			const authored = !!row.created_by && normalizeAddress(row.created_by) === wanted;
			const assigned = actions.assignTo === wanted;
			// A forwarding rule with no recorded author cannot be re-checked against
			// a live role, so a membership change stops it instead of leaving it live.
			const authorlessForward = !row.created_by && !!actions.forwardTo;
			if (!authored && !assigned && !authorlessForward) continue;
			if (assigned) actions.assignTo = null;
			if (authored || authorlessForward) {
				actions.forwardTo = null;
				this.sql.exec("UPDATE filters SET enabled = 0 WHERE id = ?", row.id);
			}
			this.sql.exec("UPDATE filters SET actions = ? WHERE id = ?", JSON.stringify(actions), row.id);
			changed++;
		}
		return changed;
	}

	async getAttachment(messageId: string, attachmentId: string): Promise<StoredAttachment | null> {
		const row = this.sql
			.exec<AttachmentRow>("SELECT * FROM attachments WHERE id = ? AND message_id = ?", attachmentId, messageId)
			.toArray()[0];
		return row ? { filename: row.filename, mimeType: row.mime_type, disposition: row.disposition, r2Key: row.r2_key } : null;
	}

	/** A message's attachments with their R2 keys, for "Download all". */
	async listAttachments(messageId: string): Promise<(StoredAttachment & { id: string; size: number })[]> {
		return this.sql
			.exec<AttachmentRow>("SELECT * FROM attachments WHERE message_id = ? ORDER BY rowid", messageId)
			.toArray()
			.map((row) => ({
				id: row.id,
				filename: row.filename,
				mimeType: row.mime_type,
				size: row.size,
				disposition: row.disposition,
				r2Key: row.r2_key,
			}));
	}

	async getRawKey(messageId: string): Promise<string | null> {
		return (
			this.sql.exec<{ raw_key: string | null }>("SELECT raw_key FROM messages WHERE id = ?", messageId).toArray()[0]?.raw_key ??
			null
		);
	}

	// ---- Actions -------------------------------------------------------------

	/**
	 * Adds/removes labels on whole threads (archive, trash, read, star, …).
	 * STARRED and UNREAD are added to the newest message only, like Gmail;
	 * everything else applies to every message.
	 */
	async modifyThreads(threadIds: string[], addLabelIds: string[], removeLabelIds: string[]): Promise<Result<ModifyResult>> {
		const invalid = this.checkLabelIds([...addLabelIds, ...removeLabelIds]);
		if (invalid) return invalid;
		if (threadIds.length > MAX_BATCH) return fail("invalid", `At most ${MAX_BATCH} threads at a time`);

		const rows = this.sql
			.exec<{ id: string; thread_id: string; unsent: number }>(
				`SELECT id, thread_id,
					EXISTS (SELECT 1 FROM message_labels WHERE message_id = messages.id AND label_id IN ('DRAFT', 'OUTBOX')) AS unsent
				 FROM messages WHERE thread_id IN (SELECT value FROM json_each(?))
				 ORDER BY thread_id, received_at, sent_at`,
				JSON.stringify(threadIds),
			)
			.toArray();
		// Stars and unread marks go on the newest real message, not on a draft.
		const latest = new Map<string, string>();
		for (const r of rows) if (!r.unsent) latest.set(r.thread_id, r.id);

		const entries = rows.map((r) => ({
			messageId: r.id,
			addLabelIds: addLabelIds.filter((l) => !LATEST_MESSAGE_ONLY.has(l) || latest.get(r.thread_id) === r.id),
			removeLabelIds,
		}));
		const result = this.applyChanges(entries);
		// Moving a snoozed conversation to the inbox, Trash or Spam ends the snooze. This isn't part of
		// the undoable change: undo then leaves the conversation archived rather than half-snoozed.
		if (addLabelIds.some((l) => l === SystemLabel.INBOX || l === SystemLabel.TRASH || l === SystemLabel.SPAM)) {
			const cancelled = this.ctx.storage.transactionSync(() => this.cancelSnoozes(threadIds));
			if (cancelled.length) this.broadcast({ type: "threads.changed", threadIds: cancelled });
		}
		await this.scheduleAlarm();
		return ok(result);
	}

	/**
	 * Adds/removes labels on every thread carrying a label, in batches. This
	 * backs "select all" when a folder has more conversations than one page.
	 * The per-message changes aren't returned: a bulk action is not undoable.
	 */
	async modifyThreadsByLabel(labelId: string, addLabelIds: string[], removeLabelIds: string[]): Promise<Result<ModifyResult>> {
		const known = this.sql.exec("SELECT 1 FROM labels WHERE id = ? LIMIT 1", labelId).toArray().length > 0;
		if (!known) return fail("invalid", "Unknown label");
		const touched = new Set<string>();
		const changes: MessageLabelChange[] = [];
		let undoable = true;
		let after: { at: number; id: string } | null = null;
		// 100 pages of 500 is far beyond a folder a person acts on at once; the
		// cap keeps a runaway request bounded.
		for (let page = 0; page < 100; page++) {
			const rows: { id: string; last_message_at: number }[] = after
				? this.sql
						.exec<{ id: string; last_message_at: number }>(
							`SELECT t.id, t.last_message_at FROM thread_labels tl JOIN threads t ON t.id = tl.thread_id
							 WHERE tl.label_id = ? AND (t.last_message_at < ? OR (t.last_message_at = ? AND t.id > ?))
							 ORDER BY t.last_message_at DESC, t.id ASC LIMIT ?`,
							labelId,
							after.at,
							after.at,
							after.id,
							MAX_BATCH,
						)
						.toArray()
				: this.sql
						.exec<{ id: string; last_message_at: number }>(
							`SELECT t.id, t.last_message_at FROM thread_labels tl JOIN threads t ON t.id = tl.thread_id
							 WHERE tl.label_id = ? ORDER BY t.last_message_at DESC, t.id ASC LIMIT ?`,
							labelId,
							MAX_BATCH,
						)
						.toArray();
			if (!rows.length) break;
			const result = await this.modifyThreads(
				rows.map((row) => row.id),
				addLabelIds,
				removeLabelIds,
			);
			if (!result.ok) return result;
			for (const id of result.value.threadIds) touched.add(id);
			if (undoable) {
				changes.push(...result.value.changes);
				// A huge folder is not worth a multi-megabyte response. The action still
				// succeeds, but the UI shows no Undo rather than a partial reversal.
				if (changes.length > MAX_BULK_UNDO_CHANGES) {
					changes.length = 0;
					undoable = false;
				}
			}
			const last = rows.at(-1)!;
			after = { at: last.last_message_at, id: last.id };
			if (rows.length < MAX_BATCH) break;
		}
		return ok({ changes, threadIds: [...touched] });
	}

	/** Adds/removes labels on individual messages; also used to undo an earlier change exactly. */
	async modifyMessages(changes: MessageLabelChange[]): Promise<Result<ModifyResult>> {
		const invalid = this.checkLabelIds(changes.flatMap((c) => [...c.addLabelIds, ...c.removeLabelIds]));
		if (invalid) return invalid;
		if (changes.length > MAX_BATCH * 20) return fail("invalid", "Too many changes at once");
		const result = this.applyChanges(changes);
		await this.scheduleAlarm();
		return ok(result);
	}

	private checkLabelIds(ids: string[]): Result<never> | null {
		const unique = [...new Set(ids)];
		if (unique.some((id) => (MANAGED_LABELS as readonly string[]).includes(id))) {
			return fail("invalid", "Sent and Drafts are managed automatically");
		}
		const found = this.sql
			.exec<{ n: number }>("SELECT COUNT(*) AS n FROM labels WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify(unique))
			.one().n;
		return found === unique.length ? null : fail("invalid", "Unknown label");
	}

	/** Applies label changes in one transaction and reports only what actually changed. */
	private applyChanges(entries: MessageLabelChange[]): ModifyResult {
		const now = Date.now();
		const result = this.ctx.storage.transactionSync(() => {
			const applied: MessageLabelChange[] = [];
			const threadIds = new Set<string>();
			for (const e of entries) {
				const threadId = this.sql
					.exec<{ thread_id: string }>("SELECT thread_id FROM messages WHERE id = ?", e.messageId)
					.toArray()[0]?.thread_id;
				if (!threadId) continue;
				const added = e.addLabelIds.filter(
					(l) =>
						this.sql.exec(
							"INSERT OR IGNORE INTO message_labels (message_id, label_id, added_at) VALUES (?, ?, ?)",
							e.messageId,
							l,
							now,
						).rowsWritten > 0,
				);
				const removed = e.removeLabelIds.filter(
					(l) =>
						this.sql.exec("DELETE FROM message_labels WHERE message_id = ? AND label_id = ?", e.messageId, l).rowsWritten > 0,
				);
				if (added.length || removed.length) {
					applied.push({ messageId: e.messageId, addLabelIds: added, removeLabelIds: removed });
					threadIds.add(threadId);
				}
			}
			for (const id of threadIds) this.refreshThreadLabels(id);
			return { changes: applied, threadIds: [...threadIds] };
		});
		if (result.threadIds.length) this.broadcast({ type: "threads.changed", threadIds: result.threadIds });
		return result;
	}

	/**
	 * Permanently deletes the Trash and Spam messages in the given threads,
	 * with their files in R2. Other messages in the same conversation stay
	 * (an inbound sender can thread a trashed message into a real
	 * conversation), and threads with nothing in Trash or Spam are skipped.
	 */
	async deleteThreads(threadIds: string[]): Promise<Result<{ threadIds: string[] }>> {
		if (threadIds.length > MAX_BATCH) return fail("invalid", `At most ${MAX_BATCH} threads at a time`);
		const { ids, keys } = this.ctx.storage.transactionSync(() => {
			const messageIds = this.sql
				.exec<{ id: string }>(
					`SELECT DISTINCT m.id FROM messages m JOIN message_labels ml ON ml.message_id = m.id
					 WHERE m.thread_id IN (SELECT value FROM json_each(?)) AND ml.label_id IN ('TRASH', 'SPAM')`,
					JSON.stringify(threadIds),
				)
				.toArray()
				.map((r) => r.id)
				.filter((id) => !this.inFlight.has(id));
			return this.deleteMessages(messageIds);
		});

		for (let i = 0; i < keys.length; i += 1000) await this.env.BUCKET.delete(keys.slice(i, i + 1000));
		if (ids.length) this.broadcast({ type: "threads.changed", threadIds: ids });
		return ok({ threadIds: ids });
	}

	/**
	 * Permanently deletes everything in Trash or Spam, in batches. Other
	 * messages in those conversations are left alone, as with a normal delete.
	 */
	async emptyLabel(labelId: "TRASH" | "SPAM"): Promise<Result<{ threadIds: string[] }>> {
		const deleted = new Set<string>();
		for (let page = 0; page < 40; page++) {
			const ids = this.sql
				.exec<{ thread_id: string }>(
					`SELECT DISTINCT m.thread_id FROM message_labels ml JOIN messages m ON m.id = ml.message_id
					 WHERE ml.label_id = ? ORDER BY m.thread_id LIMIT ?`,
					labelId,
					MAX_BATCH,
				)
				.toArray()
				.map((row) => row.thread_id);
			if (!ids.length) break;
			const result = await this.deleteThreads(ids);
			if (!result.ok) return result;
			for (const id of result.value.threadIds) deleted.add(id);
			if (ids.length < MAX_BATCH) break;
		}
		return ok({ threadIds: [...deleted] });
	}

	/**
	 * Deletes messages with their attachments and labels, then recomputes
	 * (or removes, once empty) their threads. Call inside a transaction;
	 * returns the affected thread ids and the R2 keys to delete afterwards.
	 */
	private deleteMessages(messageIds: string[]): { ids: string[]; keys: string[] } {
		if (!messageIds.length) return { ids: [], keys: [] };
		const json = JSON.stringify(messageIds);
		const inIds = "SELECT value FROM json_each(?)";
		const ids = this.sql
			.exec<{ thread_id: string }>(`SELECT DISTINCT thread_id FROM messages WHERE id IN (${inIds})`, json)
			.toArray()
			.map((r) => r.thread_id);
		const keys = this.sql
			.exec<{ k: string }>(
				`SELECT raw_key AS k FROM messages WHERE id IN (${inIds}) AND raw_key IS NOT NULL
				 UNION ALL SELECT html_key FROM messages WHERE id IN (${inIds}) AND html_key IS NOT NULL
				 UNION ALL SELECT r2_key FROM attachments WHERE message_id IN (${inIds})`,
				json,
				json,
				json,
			)
			.toArray()
			.map((r) => r.k);
		// Children first, so this works whether or not foreign keys are enforced.
		this.sql.exec(`DELETE FROM attachments WHERE message_id IN (${inIds})`, json);
		this.sql.exec(`DELETE FROM message_labels WHERE message_id IN (${inIds})`, json);
		this.sql.exec(`DELETE FROM messages WHERE id IN (${inIds})`, json);
		for (const id of ids) this.recomputeThread(id);
		return { ids, keys };
	}

	// ---- Labels --------------------------------------------------------------

	private labelNameProblem(name: string, exceptId?: string): Result<never> | null {
		const clash = this.sql
			.exec<{ id: string }>("SELECT id FROM labels WHERE name = ? COLLATE NOCASE", name)
			.toArray()
			.find((r) => r.id !== exceptId);
		return clash ? fail("conflict", `A label named "${name}" already exists`) : null;
	}

	async createLabel(name: string, color: string | null): Promise<Result<Label>> {
		const normalized = normalizeLabelName(name);
		if (!normalized.ok) return normalized;
		const clean = normalized.value;
		const problem = this.labelNameProblem(clean);
		if (problem) return problem;
		const id = crypto.randomUUID();
		this.ctx.storage.transactionSync(() => {
			this.ensureLabelAncestors(clean);
			this.sql.exec(
				"INSERT INTO labels (id, name, type, color, created_at) VALUES (?, ?, 'user', ?, ?)",
				id,
				clean,
				color,
				Date.now(),
			);
		});
		this.broadcast({ type: "threads.changed", threadIds: [] });
		return ok({ id, name: clean, type: "user", color, total: 0, unread: 0, rollupTotal: 0, rollupUnread: 0 });
	}

	async updateLabel(id: string, patch: { name?: string; color?: string | null }): Promise<Result<null>> {
		const current = this.sql.exec<{ name: string; type: string }>("SELECT name, type FROM labels WHERE id = ?", id).toArray()[0];
		if (!current || current.type !== "user") return fail("not_found", "Label not found");
		if (patch.name !== undefined) {
			const normalized = normalizeLabelName(patch.name);
			if (!normalized.ok) return normalized;
			const renamed = normalized.value;
			const labels = this.sql.exec<{ id: string; name: string; type: string }>("SELECT id, name, type FROM labels").toArray();
			const prefix = `${current.name.toLowerCase()}/`;
			const subtree = labels.filter((l) => l.type === "user" && (l.id === id || l.name.toLowerCase().startsWith(prefix)));
			const subtreeIds = new Set(subtree.map((l) => l.id));
			const next = subtree.map((l) => ({
				id: l.id,
				// Children keep the tail after the old parent's name ("/Clients/…").
				name: l.id === id ? renamed : renamed + l.name.slice(current.name.length),
			}));
			for (const row of next) {
				const normalizedChild = normalizeLabelName(row.name);
				if (!normalizedChild.ok) return fail("invalid", normalizedChild.message);
				row.name = normalizedChild.value;
				const clash = labels.find((l) => !subtreeIds.has(l.id) && l.name.toLowerCase() === row.name.toLowerCase());
				if (clash) return fail("conflict", `A label named "${clash.name}" already exists`);
			}
			this.ctx.storage.transactionSync(() => {
				this.ensureLabelAncestors(renamed);
				for (const row of next) this.sql.exec("UPDATE labels SET name = ? WHERE id = ?", row.name, row.id);
			});
		}
		if (patch.color !== undefined) this.sql.exec("UPDATE labels SET color = ? WHERE id = ?", patch.color, id);
		this.broadcast({ type: "threads.changed", threadIds: [] });
		return ok(null);
	}

	/** Removes a user label (and any labels nested under it) from every message, then deletes them. */
	async deleteLabel(id: string): Promise<Result<null>> {
		const label = this.sql.exec<{ name: string; type: string }>("SELECT name, type FROM labels WHERE id = ?", id).toArray()[0];
		if (!label || label.type !== "user") return fail("not_found", "Label not found");
		const prefix = `${label.name.toLowerCase()}/`;
		const ids = this.sql
			.exec<{ id: string; name: string; type: string }>("SELECT id, name, type FROM labels")
			.toArray()
			.filter((row) => row.type === "user" && (row.id === id || row.name.toLowerCase().startsWith(prefix)))
			.map((row) => row.id);
		this.ctx.storage.transactionSync(() => {
			const json = JSON.stringify(ids);
			this.sql.exec("DELETE FROM message_labels WHERE label_id IN (SELECT value FROM json_each(?))", json);
			this.sql.exec("DELETE FROM thread_labels WHERE label_id IN (SELECT value FROM json_each(?))", json);
			this.sql.exec("DELETE FROM labels WHERE id IN (SELECT value FROM json_each(?))", json);
		});
		this.broadcast({ type: "threads.changed", threadIds: [] });
		return ok(null);
	}

	// ---- Settings ------------------------------------------------------------

	/**
	 * Messages for the mbox or .eml.zip export, oldest first, `limit` at a time after `cursor`
	 * (a rowid). `threadIds` narrows it to the chosen conversations. Unsent drafts are left out.
	 */
	exportPage(cursor: number, limit = 100, threadIds?: string[], maxRowid?: number): { items: ExportItem[]; nextCursor: number | null } {
		const chosen = threadIds?.length ? threadIds : null;
		const rows = this.sql
			.exec<ExportRow>(
				`${EXPORT_SELECT}
				 WHERE m.rowid > ?
				   ${maxRowid === undefined ? "" : "AND m.rowid <= ?"}
				   AND NOT EXISTS (SELECT 1 FROM message_labels ml WHERE ml.message_id = m.id AND ml.label_id IN ('DRAFT', 'OUTBOX'))
				   ${chosen ? "AND m.thread_id IN (SELECT value FROM json_each(?))" : ""}
				 ORDER BY m.rowid LIMIT ?`,
				...(maxRowid === undefined
					? chosen
						? [cursor, JSON.stringify(chosen), limit + 1]
						: [cursor, limit + 1]
					: chosen
						? [cursor, maxRowid, JSON.stringify(chosen), limit + 1]
						: [cursor, maxRowid, limit + 1]),
			)
			.toArray();
		const page = rows.slice(0, limit);
		return {
			items: this.exportItems(page),
			nextCursor: rows.length > limit ? page.at(-1)!.rowid : null,
		};
	}

	/** One message for a download, rebuilt like an export. Null when it no longer exists. */
	exportMessage(id: string): ExportItem | null {
		const row = this.sql.exec<ExportRow>(`${EXPORT_SELECT} WHERE m.id = ?`, id).toArray()[0];
		return row ? this.exportItems([row])[0]! : null;
	}

	/** Turns export rows into their raw key or the pieces a rebuilt MIME needs. */
	private exportItems(rows: ExportRow[]): ExportItem[] {
		const ids = rows.filter((r) => !r.raw_key).map((r) => r.id);
		const attachments = ids.length
			? this.sql.exec<AttachmentRow>("SELECT * FROM attachments WHERE message_id IN (SELECT value FROM json_each(?)) ORDER BY rowid", JSON.stringify(ids)).toArray()
			: [];
		return rows.map((m) => ({
			id: m.id,
			rawKey: m.raw_key,
			labels: m.label_names ? m.label_names.split("\u001f").sort() : [],
			receivedAt: m.received_at,
			source: {
				from: { name: m.from_name ?? "", address: m.from_address },
				to: JSON.parse(m.to),
				cc: JSON.parse(m.cc),
				bcc: JSON.parse(m.bcc),
				replyTo: JSON.parse(m.reply_to),
				subject: m.subject,
				date: m.sent_at,
				messageId: m.message_id,
				inReplyTo: m.in_reply_to,
				references: JSON.parse(m.references || "[]"),
				text: m.text_body,
				html: m.html_body,
				htmlKey: m.html_key,
				attachments: attachments
					.filter((a) => a.message_id === m.id)
					.map((a) => ({ filename: a.filename, mimeType: a.mime_type, disposition: a.disposition, contentId: a.content_id, r2Key: a.r2_key })),
			},
		}));
	}

	usage(): MailboxUsage {
		const row = this.sql.exec<{ n: number; bytes: number }>("SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM messages").one();
		return {
			messages: row.n,
			messageBytes: row.bytes,
			messageLimitBytes: STORAGE_LIMITS.messageBytes,
			databaseBytes: this.ctx.storage.sql.databaseSize,
			databaseLimitBytes: STORAGE_LIMITS.databaseBytes,
			// The API adds the directory's snapshot totals; a Durable Object has no view of them.
			snapshotCount: 0,
			snapshotBytes: 0,
		};
	}

	// ---- Retention --------------------------------------------------------------------

	/** Internal retention bookkeeping shares the settings table but is not a setting. */
	private retentionMeta<T>(name: string, fallback: T): T {
		const row = this.sql.exec<{ value: string }>("SELECT value FROM settings WHERE key = ?", `retention_${name}`).toArray()[0];
		if (!row) return fallback;
		try {
			return JSON.parse(row.value) as T;
		} catch {
			return fallback;
		}
	}

	private setRetentionMeta(name: string, value: unknown): void {
		this.sql.exec("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)", `retention_${name}`, JSON.stringify(value));
	}

	/**
	 * Conversations a cutoff would touch, oldest first. `after` excludes the ones an
	 * older cutoff already handles, so archive and trash never count the same thread.
	 * Returns at most one more than a batch, which is how the caller spots leftovers.
	 */
	private retentionThreads(opts: { cutoff: number; keepStarred: boolean; after?: number | null; inboxOnly: boolean }): {
		id: string;
		subject: string;
	}[] {
		return this.sql
			.exec<{ id: string; subject: string }>(
				`SELECT t.id, t.subject FROM threads t
				 WHERE t.last_message_at <= ?
				   AND (? IS NULL OR t.last_message_at > ?)
				   AND NOT EXISTS (SELECT 1 FROM thread_labels x WHERE x.thread_id = t.id AND x.label_id IN ('TRASH', 'SPAM', 'SCREENER', 'SNOOZED'))
				   AND EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = t.id
				         AND NOT EXISTS (SELECT 1 FROM message_labels ml WHERE ml.message_id = m.id AND ml.label_id IN ('DRAFT', 'OUTBOX')))
				   AND (? = 0 OR NOT EXISTS (SELECT 1 FROM thread_labels s WHERE s.thread_id = t.id AND s.label_id = 'STARRED'))
				   ${opts.inboxOnly ? "AND EXISTS (SELECT 1 FROM thread_labels i WHERE i.thread_id = t.id AND i.label_id = 'INBOX')" : ""}
				 ORDER BY t.last_message_at ASC, t.id ASC
				 LIMIT ?`,
				opts.cutoff,
				opts.after ?? null,
				opts.after ?? null,
				opts.keepStarred ? 1 : 0,
				RETENTION_BATCH + 1,
			)
			.toArray();
	}

	/** Messages and bytes behind a set of conversations, ignoring drafts and the outbox. */
	private retentionStats(ids: string[]): Map<string, { messages: number; bytes: number }> {
		if (!ids.length) return new Map();
		const rows = this.sql
			.exec<{ thread_id: string; n: number; bytes: number }>(
				`SELECT m.thread_id, COUNT(*) AS n, COALESCE(SUM(m.size), 0) AS bytes FROM messages m
				 WHERE m.thread_id IN (SELECT value FROM json_each(?))
				   AND NOT EXISTS (SELECT 1 FROM message_labels ml WHERE ml.message_id = m.id AND ml.label_id IN ('DRAFT', 'OUTBOX'))
				 GROUP BY m.thread_id`,
				JSON.stringify(ids),
			)
			.toArray();
		return new Map(rows.map((row) => [row.thread_id, { messages: row.n, bytes: row.bytes }]));
	}

	/** What a policy would change today, without changing anything. */
	async previewRetention(policy: Pick<RetentionSettings, "archiveAfterDays" | "trashAfterDays" | "keepStarred">): Promise<RetentionPreview> {
		const now = Date.now();
		const trashCutoff = policy.trashAfterDays === null ? null : now - policy.trashAfterDays * DAY_MS;
		const archiveCutoff = policy.archiveAfterDays === null ? null : now - policy.archiveAfterDays * DAY_MS;
		const trashRows = trashCutoff === null ? [] : this.retentionThreads({ cutoff: trashCutoff, keepStarred: policy.keepStarred, inboxOnly: false });
		const archiveRows =
			archiveCutoff === null
				? []
				: this.retentionThreads({ cutoff: archiveCutoff, keepStarred: policy.keepStarred, after: trashCutoff, inboxOnly: true });
		const trashBatch = trashRows.slice(0, RETENTION_BATCH);
		const archiveBatch = archiveRows.slice(0, RETENTION_BATCH);
		const stats = this.retentionStats([...trashBatch, ...archiveBatch].map((thread) => thread.id));
		const sum = (rows: { id: string }[]) => rows.reduce((total, row) => (total ?? 0) + (stats.get(row.id)?.messages ?? 0), 0);
		return {
			archive: { conversations: archiveBatch.length, messages: sum(archiveBatch) },
			trash: {
				conversations: trashBatch.length,
				messages: sum(trashBatch),
				bytes: trashBatch.reduce((total, row) => total + (stats.get(row.id)?.bytes ?? 0), 0),
			},
			subjects: [...trashBatch, ...archiveBatch].slice(0, 3).map((row) => row.subject),
			truncated: trashRows.length > RETENTION_BATCH || archiveRows.length > RETENTION_BATCH,
		};
	}

	/**
	 * One retention pass. Runs at most once a day on the alarm, or immediately when
	 * `force` is set from "Clean up now". Bounded: `more` says another pass is queued.
	 */
	async runRetention(force = false): Promise<RetentionRunResult> {
		const policy = (await this.getSettings()).retention;
		if (!policy.enabled) return { archived: 0, trashed: 0, more: false };
		const now = Date.now();
		const lastRun = this.retentionMeta<number>("last_run", 0);
		const pending = this.retentionMeta<boolean>("pending", false);
		if (!force && !pending && now - lastRun < RETENTION_INTERVAL_MS) return { archived: 0, trashed: 0, more: false };

		const trashCutoff = policy.trashAfterDays === null ? null : now - policy.trashAfterDays * DAY_MS;
		const archiveCutoff = policy.archiveAfterDays === null ? null : now - policy.archiveAfterDays * DAY_MS;
		let archived = 0;
		let trashed = 0;
		let more = false;
		for (let pass = 0; pass < RETENTION_MAX_BATCHES; pass++) {
			// The oldest conversations go to Trash first, so the archive pass never sees them.
			const trashRows = trashCutoff === null ? [] : this.retentionThreads({ cutoff: trashCutoff, keepStarred: policy.keepStarred, inboxOnly: false });
			const trashBatch = trashRows.slice(0, RETENTION_BATCH);
			if (trashBatch.length) {
				const result = await this.modifyThreads(trashBatch.map((thread) => thread.id), [SystemLabel.TRASH], [SystemLabel.INBOX]);
				if (result.ok) trashed += result.value.threadIds.length;
			}
			const archiveRows =
				archiveCutoff === null
					? []
					: this.retentionThreads({ cutoff: archiveCutoff, keepStarred: policy.keepStarred, after: trashCutoff, inboxOnly: true });
			const archiveBatch = archiveRows.slice(0, RETENTION_BATCH);
			if (archiveBatch.length) {
				const result = await this.modifyThreads(archiveBatch.map((thread) => thread.id), [], [SystemLabel.INBOX]);
				if (result.ok) archived += result.value.threadIds.length;
			}
			more = trashRows.length > RETENTION_BATCH || archiveRows.length > RETENTION_BATCH;
			if (!more) break;
		}
		this.setRetentionMeta("last_run", now);
		this.setRetentionMeta("pending", more);
		await this.scheduleAlarm();
		return { archived, trashed, more };
	}

	/**
	 * When this mailbox last received and last sent real mail. Used for the
	 * directory's domain health: seeing a message is the only local proof that
	 * inbound routing or outbound sending is working.
	 */
	activity(): { lastReceivedAt: number | null; lastSentAt: number | null } {
		const row = this.sql
			.exec<{ received: number | null; sent: number | null }>(
				`SELECT
					(SELECT MAX(m.received_at) FROM messages m
					  WHERE NOT EXISTS (SELECT 1 FROM message_labels x WHERE x.message_id = m.id AND x.label_id IN ('SENT', 'DRAFT', 'OUTBOX'))) AS received,
					(SELECT MAX(m.sent_at) FROM messages m
					  WHERE EXISTS (SELECT 1 FROM message_labels x WHERE x.message_id = m.id AND x.label_id = 'SENT')) AS sent`,
			)
			.one();
		return { lastReceivedAt: row.received, lastSentAt: row.sent };
	}

	/**
	 * Aggregates one local-day window of the mailbox: sent and received cohorts,
	 * the delivery ledger's outcomes, engagement, inbound folders/authentication
	 * and local storage.
	 *
	 * Sent: `SENT` labelled, `sent_at` in the window. Received: no `SENT`,
	 * `DRAFT` or `OUTBOX` label, `received_at` in the window (so imported mail
	 * counts on the day it was originally received). Everything is grouped in
	 * SQL over an indexed range; only the per-message and top lists are limited
	 * by their own `LIMIT`.
	 */
	async analytics(options: { days: AnalyticsDays; tzOffsetMinutes: number }): Promise<AnalyticsResponse> {
		const window = analyticsWindow(options.days, options.tzOffsetMinutes, Date.now());
		// Local time is UTC minus the browser offset; shifting converts a timestamp
		// to a local day number (days since 1970) that SQL can GROUP BY directly.
		const shift = -options.tzOffsetMinutes * 60_000;
		const sentCohort = `EXISTS (SELECT 1 FROM message_labels s WHERE s.message_id = m.id AND s.label_id = 'SENT')`;
		const receivedCohort = `NOT EXISTS (
			SELECT 1 FROM message_labels s WHERE s.message_id = m.id AND s.label_id IN ('SENT', 'DRAFT', 'OUTBOX'))`;
		const dayOf = (column: string) => `CAST((${column} + ?1) / ${DAY_MS} AS INTEGER)`;

		type SentDayRow = {
			day: number;
			sent: number;
			delivered: number;
			bounced: number;
			failed: number;
			rejected: number;
			complained: number;
			pending: number;
			opened: number;
			clicked: number;
		};
		const sentByDay = this.sql
			.exec<SentDayRow>(
				`SELECT ${dayOf("m.sent_at")} AS day,
					COUNT(*) AS sent,
					SUM(m.delivery_status = 'delivered') AS delivered,
					SUM(m.delivery_status = 'bounced') AS bounced,
					SUM(m.delivery_status = 'failed') AS failed,
					SUM(m.delivery_status = 'rejected') AS rejected,
					SUM(m.delivery_status = 'complained') AS complained,
					SUM(m.delivery_status IS NULL OR m.delivery_status IN ('queued', 'sent', 'soft_bounced')) AS pending,
					SUM(EXISTS (SELECT 1 FROM message_opens o WHERE o.message_id = m.id)) AS opened,
					SUM(EXISTS (SELECT 1 FROM delivery_events e WHERE e.email_id = m.id AND e.type = 'clicked')) AS clicked
				 FROM messages m
				 WHERE m.sent_at >= ?2 AND m.sent_at < ?3 AND ${sentCohort}
				 GROUP BY 1`,
				shift,
				window.start,
				window.end,
			)
			.toArray();

		const receivedByDay = this.sql
			.exec<{ day: number; received: number }>(
				`SELECT ${dayOf("m.received_at")} AS day, COUNT(*) AS received
				 FROM messages m
				 WHERE m.received_at >= ?2 AND m.received_at < ?3 AND ${receivedCohort}
				 GROUP BY 1`,
				shift,
				window.start,
				window.end,
			)
			.toArray();

		// First match wins: Inbox, then Spam, Screener, Trash, and Archive for the rest.
		const folderRows = this.sql
			.exec<{ folder: keyof AnalyticsFolderCounts; n: number; unread: number }>(
				`SELECT CASE
						WHEN EXISTS (SELECT 1 FROM message_labels f WHERE f.message_id = m.id AND f.label_id = 'INBOX') THEN 'inbox'
						WHEN EXISTS (SELECT 1 FROM message_labels f WHERE f.message_id = m.id AND f.label_id = 'SPAM') THEN 'spam'
						WHEN EXISTS (SELECT 1 FROM message_labels f WHERE f.message_id = m.id AND f.label_id = 'SCREENER') THEN 'screener'
						WHEN EXISTS (SELECT 1 FROM message_labels f WHERE f.message_id = m.id AND f.label_id = 'TRASH') THEN 'trash'
						ELSE 'archive' END AS folder,
					COUNT(*) AS n,
					SUM(EXISTS (SELECT 1 FROM message_labels u WHERE u.message_id = m.id AND u.label_id = 'UNREAD')) AS unread
				 FROM messages m
				 WHERE m.received_at >= ?2 AND m.received_at < ?3 AND ${receivedCohort}
				 GROUP BY 1`,
				shift,
				window.start,
				window.end,
			)
			.toArray();

		// One scan of the received cohort, bucketing each auth method's raw verdict.
		const verdict = (method: AuthMethod) => `lower(coalesce(json_extract(m.auth_results, '$.${method}'), ''))`;
		const inList = (values: readonly string[]) => values.map((value) => `'${value}'`).join(", ");
		const authSums = AUTH_METHODS.map(
			(method) =>
				`SUM(${verdict(method)} IN (${inList(AUTH_PASS_VERDICTS)})) AS ${method}_pass,
				 SUM(${verdict(method)} IN (${inList(AUTH_FAIL_VERDICTS)})) AS ${method}_fail,
				 SUM(${verdict(method)} IN (${inList(AUTH_NONE_VERDICTS)})) AS ${method}_none`,
		).join(", ");
		const authRow = this.sql
			.exec<Record<string, number>>(
				`SELECT ${authSums}
				 FROM messages m
				 WHERE m.received_at >= ?2 AND m.received_at < ?3 AND ${receivedCohort}`,
				shift,
				window.start,
				window.end,
			)
			.one();

		const topSenders = this.sql
			.exec<{ address: string; name: string | null; count: number; last_at: number }>(
				// SQLite takes the bare `from_name` from the row that satisfies MAX(received_at).
				`SELECT m.from_address AS address, m.from_name AS name, COUNT(*) AS count, MAX(m.received_at) AS last_at
				 FROM messages m
				 WHERE m.received_at >= ?2 AND m.received_at < ?3 AND ${receivedCohort}
				 GROUP BY m.from_address
				 ORDER BY count DESC, last_at DESC
				 LIMIT 20`,
				shift,
				window.start,
				window.end,
			)
			.toArray();

		const own = await this.ownAddresses();
		const topRecipients = this.sql
			.exec<{ address: string; count: number }>(
				`SELECT coalesce(nullif(m.delivered_to, ''), ?4) AS address, COUNT(*) AS count
				 FROM messages m
				 WHERE m.received_at >= ?2 AND m.received_at < ?3 AND ${receivedCohort}
				 GROUP BY 1
				 ORDER BY count DESC, address
				 LIMIT 10`,
				shift,
				window.start,
				window.end,
				own?.address ?? "",
			)
			.toArray();

		const messages = this.sql
			.exec<{
				id: string;
				thread_id: string;
				subject: string;
				sent_at: number;
				delivery_status: DeliveryStatus | null;
				opens: number;
				last_opened_at: number | null;
				clicks: number;
				last_clicked_at: number | null;
				recipient_count: number;
			}>(
				`SELECT m.id, m.thread_id, m.subject, m.sent_at, m.delivery_status,
					COALESCE((SELECT open_count FROM message_opens o WHERE o.message_id = m.id), 0) AS opens,
					(SELECT last_opened_at FROM message_opens o WHERE o.message_id = m.id) AS last_opened_at,
					(SELECT COUNT(*) FROM delivery_events e WHERE e.email_id = m.id AND e.type = 'clicked') AS clicks,
					(SELECT MAX(occurred_at) FROM delivery_events e WHERE e.email_id = m.id AND e.type = 'clicked') AS last_clicked_at,
					json_array_length(m."to") + json_array_length(m.cc) + json_array_length(m.bcc) AS recipient_count
				 FROM messages m
				 WHERE m.sent_at >= ?1 AND m.sent_at < ?2 AND ${sentCohort}
				 ORDER BY m.sent_at DESC, m.id DESC
				 LIMIT 100`,
				window.start,
				window.end,
			)
			.toArray();

		const links = this.sql
			.exec<{ url: string; clicks: number; last_clicked_at: number }>(
				`SELECT e.url AS url, COUNT(*) AS clicks, MAX(e.occurred_at) AS last_clicked_at
				 FROM delivery_events e
				 JOIN messages m ON m.id = e.email_id
				 WHERE e.type = 'clicked' AND e.url IS NOT NULL
				   AND m.sent_at >= ?1 AND m.sent_at < ?2 AND ${sentCohort}
				 GROUP BY e.url
				 ORDER BY last_clicked_at DESC, url
				 LIMIT 50`,
				window.start,
				window.end,
			)
			.toArray();

		const sum = (rows: readonly Record<string, number>[], key: string) => rows.reduce((total, row) => total + (row[key] ?? 0), 0);
		const totals = {
			sent: sum(sentByDay, "sent"),
			delivered: sum(sentByDay, "delivered"),
			bounced: sum(sentByDay, "bounced"),
			failed: sum(sentByDay, "failed"),
			rejected: sum(sentByDay, "rejected"),
			complained: sum(sentByDay, "complained"),
			pending: sum(sentByDay, "pending"),
			opened: sum(sentByDay, "opened"),
			clicked: sum(sentByDay, "clicked"),
			received: sum(receivedByDay, "received"),
		};

		// A message counts on the day its cohort event happened, not the day it was opened.
		const dateOfDay = (day: number) => new Date(day * DAY_MS).toISOString().slice(0, 10);
		const sentDays = new Map(sentByDay.map((row) => [dateOfDay(row.day), row]));
		const receivedDays = new Map(receivedByDay.map((row) => [dateOfDay(row.day), row]));
		const timeseries: AnalyticsTimeseriesPoint[] = window.dates.map((date) => {
			const sent = sentDays.get(date);
			return {
				date,
				sent: sent?.sent ?? 0,
				delivered: sent?.delivered ?? 0,
				bounced: sent?.bounced ?? 0,
				failed: sent?.failed ?? 0,
				opened: sent?.opened ?? 0,
				clicked: sent?.clicked ?? 0,
				received: receivedDays.get(date)?.received ?? 0,
			};
		});

		const folders: AnalyticsFolderCounts = { inbox: 0, spam: 0, screener: 0, trash: 0, archive: 0 };
		let unread = 0;
		for (const row of folderRows) {
			folders[row.folder] = row.n;
			unread += row.unread;
		}

		const auth = Object.fromEntries(
			AUTH_METHODS.map((method) => {
				const pass = authRow[`${method}_pass`] ?? 0;
				const fail = authRow[`${method}_fail`] ?? 0;
				const none = authRow[`${method}_none`] ?? 0;
				// Anything that isn't pass/fail/none is "other" (neutral, a new keyword).
				return [method, { pass, fail, none, other: Math.max(0, totals.received - pass - fail - none) } satisfies AnalyticsAuthCounts];
			}),
		) as Record<AuthMethod, AnalyticsAuthCounts>;

		const usage = this.usage();
		const attachments = this.sql
			.exec<{ count: number; bytes: number }>("SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS bytes FROM attachments")
			.one();

		// Opens and clicks are measured against deliveries when there are any.
		const openRate = rate(totals.opened, totals.delivered || totals.sent);
		const clickRate = rate(totals.clicked, totals.delivered || totals.sent);

		return {
			window,
			overview: {
				...totals,
				rates: {
					delivery: rate(totals.delivered, totals.sent),
					bounce: rate(totals.bounced, totals.sent),
					complaint: rate(totals.complained, totals.sent),
					open: openRate,
					click: clickRate,
				},
				timeseries,
			},
			engagement: {
				totals: {
					sent: totals.sent,
					delivered: totals.delivered,
					opened: totals.opened,
					clicked: totals.clicked,
					openRate,
					clickRate,
				},
				messages: messages.map((row) => ({
					id: row.id,
					threadId: row.thread_id,
					subject: row.subject,
					sentAt: row.sent_at,
					recipientCount: row.recipient_count,
					status: row.delivery_status,
					opens: row.opens,
					lastOpenedAt: row.last_opened_at,
					clicks: row.clicks,
					lastClickedAt: row.last_clicked_at,
				})),
				links: links.map((row) => ({ url: row.url, clicks: row.clicks, lastClickedAt: row.last_clicked_at })),
			},
			inbound: {
				received: totals.received,
				unread,
				folders,
				auth,
				topSenders: topSenders.map((row) => ({
					address: row.address,
					name: row.name ?? "",
					count: row.count,
					lastAt: row.last_at,
				})),
				topRecipients,
			},
			usage: {
				...usage,
				attachments,
				sent: totals.sent,
				received: totals.received,
			},
		};
	}

	async getSettings(viewer?: string): Promise<MailboxSettings> {
		const rows = this.sql.exec<{ key: string; value: string }>("SELECT key, value FROM settings").toArray();
		// Internal bookkeeping (retention timestamps) lives in the same table but isn't a setting.
		const stored = Object.fromEntries(
			rows.filter((r) => r.key in DEFAULT_SETTINGS).map((r) => [r.key, JSON.parse(r.value)]),
		) as Partial<MailboxSettings>;
		const base: MailboxSettings = {
			...DEFAULT_SETTINGS,
			...stored,
			vacation: { ...DEFAULT_VACATION, ...stored.vacation },
			retention: { ...DEFAULT_RETENTION, ...stored.retention },
			allowedRecipients: Array.isArray(stored.allowedRecipients) ? stored.allowedRecipients : DEFAULT_SETTINGS.allowedRecipients,
			aliasIdentities:
				stored.aliasIdentities && typeof stored.aliasIdentities === "object" ? stored.aliasIdentities : DEFAULT_SETTINGS.aliasIdentities,
			defaultFrom: typeof stored.defaultFrom === "string" ? stored.defaultFrom : null,
		};
		const identity = this.userIdentity(viewer);
		if (!identity) return base;
		let aliasIdentities = base.aliasIdentities;
		try {
			const parsed = JSON.parse(identity.alias_identities) as unknown;
			if (parsed && typeof parsed === "object") aliasIdentities = parsed as MailboxSettings["aliasIdentities"];
		} catch {
			// A damaged row falls back to the mailbox identity.
		}
		return {
			...base,
			signature: identity.signature,
			defaultFrom: identity.default_from,
			aliasIdentities,
		};
	}

	private userIdentity(rawEmail: string | null | undefined): {
		user_email: string;
		signature: string;
		default_from: string | null;
		alias_identities: string;
		updated_at: number;
	} | undefined {
		if (!rawEmail) return undefined;
		return this.sql
			.exec<{ user_email: string; signature: string; default_from: string | null; alias_identities: string; updated_at: number }>(
				"SELECT * FROM user_identity WHERE user_email = ?",
				normalizeAddress(rawEmail),
			)
			.toArray()[0];
	}

	/**
	 * Saves this person's signature, default From and alias identities. A row is
	 * created on first save; until then the mailbox settings remain the fallback.
	 */
	async updateUserIdentity(
		rawEmail: string,
		patch: Partial<Pick<MailboxSettings, "signature" | "defaultFrom" | "aliasIdentities">>,
	): Promise<MailboxSettings> {
		const email = normalizeAddress(rawEmail);
		const current = this.userIdentity(email);
		const base = await this.getSettings();
		const signature = patch.signature ?? current?.signature ?? base.signature;
		const defaultFrom = patch.defaultFrom === undefined ? (current ? current.default_from : base.defaultFrom) : patch.defaultFrom;
		let aliasIdentities = patch.aliasIdentities ?? base.aliasIdentities;
		if (patch.aliasIdentities === undefined && current) {
			try {
				const parsed = JSON.parse(current.alias_identities) as unknown;
				if (parsed && typeof parsed === "object") aliasIdentities = parsed as MailboxSettings["aliasIdentities"];
			} catch {
				// Keep the mailbox identity.
			}
		}
		this.sql.exec(
			"INSERT OR REPLACE INTO user_identity (user_email, signature, default_from, alias_identities, updated_at) VALUES (?, ?, ?, ?, ?)",
			email,
			signature,
			defaultFrom,
			JSON.stringify(aliasIdentities),
			Date.now(),
		);
		return this.getSettings(email);
	}

	async updateSettings(patch: Partial<MailboxSettings>): Promise<MailboxSettings> {
		// Changing the vacation responder starts it afresh: everyone may get one reply again.
		if (patch.vacation) this.sql.exec("DELETE FROM vacation_replies");
		let retentionChanged = false;
		for (const [key, value] of Object.entries(patch)) {
			if (value === undefined || !(key in DEFAULT_SETTINGS)) continue;
			this.sql.exec("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)", key, JSON.stringify(value));
			if (key === "retention") retentionChanged = true;
		}
		// A new policy takes effect on the next daily pass; "Clean up now" runs one immediately.
		if (retentionChanged) {
			this.setRetentionMeta("last_run", Date.now());
			this.setRetentionMeta("pending", false);
			await this.scheduleAlarm();
		}
		return this.getSettings();
	}

	/** Drops an alias's writing identity after the directory removes that alias. */
	async forgetAlias(rawAddress: string): Promise<void> {
		const address = normalizeAddress(rawAddress);
		this.ctx.storage.transactionSync(() => {
			const rows = this.sql
				.exec<{ key: string; value: string }>("SELECT key, value FROM settings WHERE key IN ('aliasIdentities', 'defaultFrom')")
				.toArray();
			for (const row of rows) {
				let value: unknown;
				try {
					value = JSON.parse(row.value);
				} catch {
					continue;
				}
				if (row.key === "aliasIdentities") {
					if (!value || typeof value !== "object" || !(address in (value as Record<string, unknown>))) continue;
					delete (value as Record<string, unknown>)[address];
					this.sql.exec("INSERT OR REPLACE INTO settings (key, value) VALUES ('aliasIdentities', ?)", JSON.stringify(value));
				} else if (typeof value === "string" && normalizeAddress(value) === address) {
					this.sql.exec("DELETE FROM settings WHERE key = 'defaultFrom'");
				}
			}
			// Each person's identity may name the alias too.
			const people = this.sql
				.exec<{ user_email: string; default_from: string | null; alias_identities: string }>(
					"SELECT user_email, default_from, alias_identities FROM user_identity",
				)
				.toArray();
			for (const person of people) {
				let aliases: Record<string, unknown> = {};
				try {
					const parsed = JSON.parse(person.alias_identities) as unknown;
					if (parsed && typeof parsed === "object") aliases = parsed as Record<string, unknown>;
				} catch {
					// Start from an empty map.
				}
				const hadAlias = address in aliases;
				const hadDefault = person.default_from ? normalizeAddress(person.default_from) === address : false;
				if (!hadAlias && !hadDefault) continue;
				delete aliases[address];
				this.sql.exec(
					"UPDATE user_identity SET alias_identities = ?, default_from = ? WHERE user_email = ?",
					JSON.stringify(aliases),
					hadDefault ? null : person.default_from,
					person.user_email,
				);
			}
		});
	}

	// ---- Idempotent sends -----------------------------------------------------

	/**
	 * Reserves an Idempotency-Key, or returns the answer the key already got.
	 * A reservation left behind by a crashed request expires after 15 minutes;
	 * finished answers are kept for a day. Callers must finish or abandon a
	 * "new" reservation, so a retry can proceed.
	 */
	async beginIdempotent(key: string, operation: string): Promise<Result<IdempotencyBeginning>> {
		const now = Date.now();
		this.pruneIdempotency(now);
		const row = this.sql
			.exec<{ operation: string; status: number; response: string | null }>(
				"SELECT operation, status, response FROM idempotency_keys WHERE key = ?",
				key,
			)
			.toArray()[0];
		if (row) {
			if (row.operation !== operation) return fail("conflict", "This Idempotency-Key was already used for a different request");
			if (row.response === null) return ok({ state: "pending" });
			return ok({ state: "done", status: row.status, body: row.response });
		}
		this.sql.exec("INSERT INTO idempotency_keys (key, operation, status, response, created_at) VALUES (?, ?, 0, NULL, ?)", key, operation, now);
		return ok({ state: "new" });
	}

	/** Stores the answer that later requests with this key receive. */
	async finishIdempotent(key: string, status: number, body: string): Promise<void> {
		this.sql.exec("UPDATE idempotency_keys SET status = ?, response = ? WHERE key = ? AND response IS NULL", status, body, key);
	}

	/** Releases a reservation after a refused or failed request, so a retry can try again. */
	async abandonIdempotent(key: string): Promise<void> {
		this.sql.exec("DELETE FROM idempotency_keys WHERE key = ? AND response IS NULL", key);
	}

	private pruneIdempotency(now = Date.now()): void {
		this.sql.exec(
			"DELETE FROM idempotency_keys WHERE (response IS NULL AND created_at < ?) OR created_at < ?",
			now - IDEMPOTENCY_PENDING_TTL_MS,
			now - IDEMPOTENCY_TTL_MS,
		);
	}

	// ---- Drafts ----------------------------------------------------------------

	/** Whether an address is an administrator through ADMIN_EMAILS or the directory. */
	private async isAdminAddress(rawEmail: string | null | undefined): Promise<boolean> {
		if (!rawEmail) return false;
		const email = normalizeAddress(rawEmail);
		return adminEmails(this.env).has(email) || (await getRegistry(this.env).isAdmin(email));
	}

	/** The addresses this mailbox may send from: its own, then its aliases and their names. */
	private async ownAddresses(): Promise<{ address: string; displayName: string; aliases: string[]; aliasNames: Record<string, string> } | null> {
		const mailboxId = this.ctx.id.name;
		if (!mailboxId) return null;
		const entry = await getRegistry(this.env).getMailbox(mailboxId);
		return entry
			? { address: entry.address, displayName: entry.displayName, aliases: entry.aliases, aliasNames: entry.aliasNames ?? {} }
			: null;
	}

	/**
	 * Validates a draft's From against the mailbox's own address and aliases, and
	 * returns the display name that identity should use.
	 */
	private async chosenFrom(raw: string | undefined): Promise<Result<{ address: string; name: string }>> {
		const own = await this.ownAddresses();
		if (!own) return fail("not_found", "Mailbox not found");
		const address = raw ? normalizeAddress(raw) : own.address;
		if (address !== own.address && !own.aliases.includes(address)) {
			return fail("invalid", "A message can only be sent from this mailbox's own address or one of its aliases");
		}
		return ok({ address, name: own.aliasNames[address] || own.displayName });
	}

	/**
	 * Creates a draft. Replies and forwards join the parent's thread and carry
	 * In-Reply-To/References; forwards also copy the parent's attachments.
	 */
	async createDraft(input: {
		mailboxId: string;
		sender: EmailAddress;
		/** The person writing; defaults to the mailbox address for older callers. */
		actor?: string;
		request: CreateDraftRequest;
	}): Promise<Result<DraftDetail>> {
		const { request } = input;
		let parent: { thread_id: string; message_id: string | null; references: string | null; delivered_to: string | null } | undefined;
		if (request.parent) {
			parent = this.sql
				.exec<{ thread_id: string; message_id: string | null; references: string | null; delivered_to: string | null }>(
					`SELECT thread_id, message_id, "references", delivered_to FROM messages WHERE id = ?`,
					request.parent.messageId,
				)
				.toArray()[0];
			if (!parent) return fail("not_found", "The message you're replying to no longer exists");
		}

		// A reply goes out from the address it was delivered to when that is one of
		// this mailbox's aliases; otherwise new mail and forwards use the default
		// identity, and a reply falls back to the mailbox itself.
		const own = await this.ownAddresses();
		const { defaultFrom } = await this.getSettings(input.actor ?? input.sender.address);
		const composeFrom =
			defaultFrom && (!own || normalizeAddress(defaultFrom) === own.address || own.aliases.includes(normalizeAddress(defaultFrom)))
				? normalizeAddress(defaultFrom)
				: undefined;
		const replyFrom = parent?.delivered_to && own?.aliases.includes(parent.delivered_to) ? parent.delivered_to : undefined;
		const fallbackFrom = request.parent?.kind === "reply" ? replyFrom : composeFrom;
		const chosenFrom = await this.chosenFrom(request.from ?? fallbackFrom);
		if (!chosenFrom.ok) return chosenFrom;

		const id = crypto.randomUUID();
		const keys = messageKeys(input.mailboxId, id);
		const copied: (AttachmentInfo & { r2Key: string })[] = [];
		if (request.parent?.kind === "forward") {
			const originals = this.sql
				.exec<AttachmentRow>("SELECT * FROM attachments WHERE message_id = ? ORDER BY rowid", request.parent.messageId)
				.toArray();
			for (const a of originals) {
				const object = await this.env.BUCKET.get(a.r2_key);
				if (!object) continue;
				const copy = { id: crypto.randomUUID(), filename: a.filename, mimeType: a.mime_type, size: a.size, contentId: a.content_id, disposition: a.disposition };
				const r2Key = keys.attachment(copy.id);
				await this.env.BUCKET.put(r2Key, object.body, { httpMetadata: { contentType: a.mime_type } });
				copied.push({ ...copy, r2Key });
			}
		}

		const fields: DraftFields = {
			to: request.to ?? [],
			cc: request.cc ?? [],
			bcc: request.bcc ?? [],
			subject: cleanSubject(request.subject ?? ""),
			html: request.html ?? "",
			// An explicit choice wins; otherwise a configured domain starts tracked.
			trackOpens: request.trackOpens ?? addressInDomains(input.sender.address, this.env.TRACK_BY_DEFAULT_DOMAINS),
		};
		const now = Date.now();
		const references = parent ? [...(JSON.parse(parent.references ?? "[]") as string[]), ...(parent.message_id ? [parent.message_id] : [])] : [];

		this.ctx.storage.transactionSync(() => {
			const threadId = parent?.thread_id ?? this.createThread(fields);
			const text = htmlToText(fields.html);
			this.insertMessage(threadId, {
				id,
				messageId: null,
				inReplyTo: parent?.message_id ?? null,
				references: references.slice(-MAX_REFERENCES),
				...fields,
				from: { name: chosenFrom.value.name || input.sender.name, address: chosenFrom.value.address },
				replyTo: [],
				sentAt: now,
				receivedAt: now,
				text: text.slice(0, TEXT_LIMIT),
				htmlKey: null,
				rawKey: null,
				size: fields.html.length + copied.reduce((n, a) => n + a.size, 0),
				authResults: null,
				attachments: copied,
				labelIds: [SystemLabel.DRAFT],
			});
			this.sql.exec("UPDATE messages SET track_opens = ? WHERE id = ?", fields.trackOpens ? 1 : 0, id);
			this.recomputeThread(threadId);
		});
		const draft = this.readDraft(id)!;
		this.broadcast({ type: "threads.changed", threadIds: [draft.threadId] });
		return ok(draft);
	}

	async getDraft(id: string): Promise<DraftDetail | null> {
		return this.readDraft(id);
	}

	private draftRow(id: string): DraftRow | undefined {
		return this.sql.exec<DraftRow>(`SELECT ${DRAFT_COLUMNS} FROM messages m WHERE m.id = ?`, id).toArray()[0];
	}

	/** A message that is still a draft (or waiting to be sent) as the composer sees it. */
	private readDraft(id: string): DraftDetail | null {
		const row = this.draftRow(id);
		const labels = row?.label_ids?.split(",") ?? [];
		if (!row || !(labels.includes(SystemLabel.DRAFT) || labels.includes(SystemLabel.OUTBOX))) return null;
		const outbox = labels.includes(SystemLabel.OUTBOX);
		const sendAt = outbox ? row.send_at : null;
		return {
			id: row.id,
			threadId: row.thread_id,
			to: JSON.parse(row.to),
			cc: JSON.parse(row.cc),
			bcc: JSON.parse(row.bcc),
			subject: row.subject,
			html: row.html_body ?? "",
			from: row.from_address,
			trackOpens: !!row.track_opens,
			attachments: this.attachmentsOf(id),
			sendAt,
			scheduled: sendAt !== null && sendAt > Date.now() + SCHEDULE_MARGIN_MS,
			sendError: row.send_error,
			version: row.version,
			updatedAt: row.received_at,
		};
	}

	private attachmentsOf(messageId: string): AttachmentInfo[] {
		return this.sql
			.exec<AttachmentRow>("SELECT * FROM attachments WHERE message_id = ? ORDER BY rowid", messageId)
			.toArray()
			.map((a) => ({ id: a.id, filename: a.filename, mimeType: a.mime_type, size: a.size, contentId: a.content_id, disposition: a.disposition }));
	}

	private isDraft(id: string): boolean {
		return (
			this.sql.exec("SELECT 1 FROM message_labels WHERE message_id = ? AND label_id = 'DRAFT'", id).toArray().length > 0
		);
	}

	private draftProblem(id: string): Result<never> | null {
		if (this.isDraft(id)) return null;
		const exists = this.sql.exec("SELECT 1 FROM messages WHERE id = ?", id).toArray().length > 0;
		return exists ? fail("conflict", "This message has already been sent") : fail("not_found", "Draft not found");
	}

	async updateDraft(id: string, fields: DraftFields, expectedVersion?: number): Promise<Result<DraftDetail>> {
		const problem = this.draftProblem(id);
		if (problem) return problem;
		if (expectedVersion !== undefined) {
			const current = this.sql.exec<{ version: number }>("SELECT version FROM messages WHERE id = ?", id).one().version;
			if (current !== expectedVersion) {
				return fail("conflict", "This draft changed in another window. Reopen it before saving.");
			}
		}
		const chosenFrom = fields.from === undefined ? null : await this.chosenFrom(fields.from);
		if (chosenFrom && !chosenFrom.ok) return chosenFrom;
		const subject = cleanSubject(fields.subject);
		const text = htmlToText(fields.html);
		const now = Date.now();
		let raced = false;
		const threadId = this.ctx.storage.transactionSync(() => {
			const { thread_id } = this.sql.exec<{ thread_id: string }>("SELECT thread_id FROM messages WHERE id = ?", id).one();
			const attachmentBytes = this.sql
				.exec<{ n: number | null }>("SELECT SUM(size) AS n FROM attachments WHERE message_id = ?", id)
				.one().n ?? 0;
			// The version guard is repeated in the UPDATE so a save that interleaves
			// with another one (at the await above) still can't overwrite it.
			const updated = this.sql.exec(
				`UPDATE messages SET "to" = ?, cc = ?, bcc = ?, subject = ?, html_body = ?, text_body = ?, snippet = ?,
					size = ?, sent_at = ?, received_at = ?, send_error = NULL,
					from_address = coalesce(?, from_address),
					from_name = coalesce(?, from_name),
					track_opens = coalesce(?, track_opens),
					version = version + 1
				 WHERE id = ?${expectedVersion === undefined ? "" : " AND version = ?"}`,
				JSON.stringify(fields.to),
				JSON.stringify(fields.cc),
				JSON.stringify(fields.bcc),
				subject,
				fields.html,
				text.slice(0, TEXT_LIMIT),
				makeSnippet(text, null),
				fields.html.length + attachmentBytes,
				now,
				now,
				chosenFrom ? chosenFrom.value.address : null,
				chosenFrom ? chosenFrom.value.name : null,
				fields.trackOpens === undefined ? null : fields.trackOpens ? 1 : 0,
				id,
				...(expectedVersion === undefined ? [] : [expectedVersion]),
			);
			if (!updated.rowsWritten) {
				raced = true;
				return "";
			}
			// A thread that is only this draft is named after it.
			this.sql.exec(
				`UPDATE threads SET subject = ?, normalized_subject = ?
				 WHERE id = ? AND (SELECT COUNT(*) FROM messages WHERE thread_id = ?) = 1`,
				subject,
				normalizeSubject(subject),
				thread_id,
				thread_id,
			);
			this.recomputeThread(thread_id);
			return thread_id;
		});
		if (raced) return fail("conflict", "This draft changed in another window. Reopen it before saving.");
		this.broadcast({ type: "threads.changed", threadIds: [threadId] });
		return ok(this.readDraft(id)!);
	}

	/** Deletes a draft and its attachments. */
	async discardDraft(id: string): Promise<Result<null>> {
		const problem = this.draftProblem(id);
		if (problem) return problem;
		const { threadId, keys } = this.ctx.storage.transactionSync(() => {
			const { thread_id } = this.sql.exec<{ thread_id: string }>("SELECT thread_id FROM messages WHERE id = ?", id).one();
			const keys = this.sql
				.exec<{ r2_key: string }>("SELECT r2_key FROM attachments WHERE message_id = ?", id)
				.toArray()
				.map((r) => r.r2_key);
			this.sql.exec("DELETE FROM attachments WHERE message_id = ?", id);
			this.sql.exec("DELETE FROM message_labels WHERE message_id = ?", id);
			this.sql.exec(
				"UPDATE approvals SET status = 'rejected', decided_at = ?, error = 'The draft was deleted' WHERE draft_id = ? AND status = 'pending'",
				Date.now(),
				id,
			);
			this.sql.exec("DELETE FROM messages WHERE id = ?", id);
			this.recomputeThread(thread_id);
			return { threadId: thread_id, keys };
		});
		if (keys.length) await this.env.BUCKET.delete(keys);
		this.broadcast({ type: "threads.changed", threadIds: [threadId] });
		return ok(null);
	}

	/** Records an attachment the Worker has already uploaded to R2. The caller deletes the upload on failure. */
	async addDraftAttachment(draftId: string, attachment: AttachmentInfo & { r2Key: string }): Promise<Result<AttachmentInfo>> {
		const problem = this.draftProblem(draftId);
		if (problem) return problem;
		const { n, bytes } = this.sql
			.exec<{ n: number; bytes: number | null }>("SELECT COUNT(*) AS n, SUM(size) AS bytes FROM attachments WHERE message_id = ?", draftId)
			.one();
		if (n >= SEND_LIMITS.attachments) return fail("too_large", `At most ${SEND_LIMITS.attachments} attachments per message`);
		if ((bytes ?? 0) + attachment.size > SEND_LIMITS.messageBytes) return fail("too_large", "Attachments can add up to at most 25 MB");

		const threadId = this.ctx.storage.transactionSync(() => {
			this.sql.exec(
				`INSERT INTO attachments (id, message_id, filename, mime_type, size, content_id, disposition, r2_key)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
				attachment.id,
				draftId,
				attachment.filename,
				attachment.mimeType,
				attachment.size,
				attachment.contentId,
				attachment.disposition,
				attachment.r2Key,
			);
			this.sql.exec(
				`UPDATE messages SET size = size + ?, has_attachments = has_attachments OR ? WHERE id = ?`,
				attachment.size,
				attachment.disposition === "attachment" ? 1 : 0,
				draftId,
			);
			const { thread_id } = this.sql.exec<{ thread_id: string }>("SELECT thread_id FROM messages WHERE id = ?", draftId).one();
			reindexFilenames(this.sql, draftId);
			this.recomputeThread(thread_id);
			return thread_id;
		});
		this.broadcast({ type: "threads.changed", threadIds: [threadId] });
		const { r2Key: _key, ...info } = attachment;
		return ok(info);
	}

	async removeDraftAttachment(draftId: string, attachmentId: string): Promise<Result<null>> {
		const problem = this.draftProblem(draftId);
		if (problem) return problem;
		const row = this.sql
			.exec<AttachmentRow>("SELECT * FROM attachments WHERE id = ? AND message_id = ?", attachmentId, draftId)
			.toArray()[0];
		if (!row) return fail("not_found", "Attachment not found");
		const threadId = this.ctx.storage.transactionSync(() => {
			this.sql.exec("DELETE FROM attachments WHERE id = ?", attachmentId);
			this.sql.exec(
				`UPDATE messages SET size = MAX(0, size - ?),
					has_attachments = EXISTS (SELECT 1 FROM attachments WHERE message_id = ? AND disposition = 'attachment')
				 WHERE id = ?`,
				row.size,
				draftId,
				draftId,
			);
			const { thread_id } = this.sql.exec<{ thread_id: string }>("SELECT thread_id FROM messages WHERE id = ?", draftId).one();
			reindexFilenames(this.sql, draftId);
			this.recomputeThread(thread_id);
			return thread_id;
		});
		await this.env.BUCKET.delete(row.r2_key);
		this.broadcast({ type: "threads.changed", threadIds: [threadId] });
		return ok(null);
	}

	// ---- Agent send approvals --------------------------------------------------

	private approvalRow(id: string): ApprovalRow | undefined {
		return this.sql.exec<ApprovalRow>("SELECT * FROM approvals WHERE id = ?", id).toArray()[0];
	}

	/** The draft as an approval previews it, whatever label it carries now. */
	private approvalMessage(id: string): ApprovalMessageRow | undefined {
		return this.sql.exec<ApprovalMessageRow>(`SELECT ${DRAFT_COLUMNS}, m.snippet FROM messages m WHERE m.id = ?`, id).toArray()[0];
	}

	/**
	 * A digest of everything an approval would send: the addresses, subject,
	 * body, tracking choice and the ordered attachment ids. Attachment changes
	 * don't bump messages.version, so the ids have to be part of the binding.
	 */
	private async contentBinding(draftId: string): Promise<string> {
		const row = this.sql
			.exec<{
				from_address: string;
				to: string;
				cc: string;
				bcc: string;
				subject: string;
				html_body: string | null;
				track_opens: number;
			}>(
				`SELECT from_address, "to", cc, bcc, subject, html_body, track_opens FROM messages WHERE id = ?`,
				draftId,
			)
			.toArray()[0];
		if (!row) return "";
		const attachments = this.sql
			.exec<{ id: string }>("SELECT id FROM attachments WHERE message_id = ? ORDER BY id", draftId)
			.toArray()
			.map((a) => a.id);
		const canonical = JSON.stringify([
			row.from_address,
			JSON.parse(row.to),
			JSON.parse(row.cc),
			JSON.parse(row.bcc),
			row.subject,
			row.html_body ?? "",
			!!row.track_opens,
			attachments,
		]);
		const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical)));
		return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
	}

	/** Recomputes a pending approval's binding to the draft as it is now. */
	private async refreshApprovalBinding(row: ApprovalRow): Promise<ApprovalRow> {
		if (row.status !== "pending" || !this.readDraft(row.draft_id)) return row;
		const binding = await this.contentBinding(row.draft_id);
		if (!binding || binding === row.content_binding) return row;
		this.sql.exec("UPDATE approvals SET content_binding = ? WHERE id = ?", binding, row.id);
		return { ...row, content_binding: binding };
	}

	private summaryOf(row: ApprovalRow): ApprovalSummary {
		const message = this.approvalMessage(row.draft_id);
		return {
			id: row.id,
			draftId: row.draft_id,
			threadId: message?.thread_id ?? null,
			status: row.status,
			to: message ? JSON.parse(message.to) : [],
			cc: message ? JSON.parse(message.cc) : [],
			bcc: message ? JSON.parse(message.bcc) : [],
			subject: message?.subject ?? "",
			snippet: message?.snippet ?? "",
			attachmentCount: message ? this.attachmentsOf(row.draft_id).filter((a) => a.disposition === "attachment").length : 0,
			requestedBy: row.requested_by,
			requestedByToken: row.requested_by_token,
			createdAt: row.created_at,
			decidedBy: row.decided_by,
			decidedAt: row.decided_at,
			error: row.error,
		};
	}

	private detailOf(row: ApprovalRow): ApprovalDetail {
		const summary = this.summaryOf(row);
		const message = this.approvalMessage(row.draft_id);
		return {
			...summary,
			html: message?.html_body ?? "",
			trackOpens: !!message?.track_opens,
			attachments: message ? this.attachmentsOf(row.draft_id) : [],
			binding: row.content_binding ?? "",
		};
	}

	/** Pending approvals whose draft was deleted become rejected with an error note. */
	private expireDraftlessApprovals(): void {
		this.sql.exec(
			`UPDATE approvals SET status = 'rejected', decided_at = ?, error = 'The draft was deleted'
			 WHERE status = 'pending' AND NOT EXISTS (SELECT 1 FROM messages WHERE id = approvals.draft_id)`,
			Date.now(),
		);
	}

	private decide(id: string, status: ApprovalStatus, decidedBy: string, error: string | null): void {
		this.sql.exec(
			"UPDATE approvals SET status = ?, decided_by = ?, decided_at = ?, error = ? WHERE id = ?",
			status,
			normalizeAddress(decidedBy),
			Date.now(),
			error,
			id,
		);
	}

	/** Marks any pending approval for a send as decided, so it can't be approved twice. */
	private settlePendingApprovals(draftId: string, status: ApprovalStatus, decidedBy: string | null): void {
		this.sql.exec(
			`UPDATE approvals SET status = ?, decided_by = coalesce(?, decided_by), decided_at = ?, error = NULL
			 WHERE draft_id = ? AND status = 'pending'`,
			status,
			decidedBy ? normalizeAddress(decidedBy) : null,
			Date.now(),
			draftId,
		);
	}

	async listApprovals(options: { status?: ApprovalStatus; limit?: number } = {}): Promise<ApprovalSummary[]> {
		this.expireDraftlessApprovals();
		const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 200);
		const status = options.status && APPROVAL_STATUSES.includes(options.status) ? options.status : null;
		const rows = status
			? this.sql.exec<ApprovalRow>("SELECT * FROM approvals WHERE status = ? ORDER BY created_at DESC LIMIT ?", status, limit).toArray()
			: this.sql.exec<ApprovalRow>("SELECT * FROM approvals ORDER BY created_at DESC LIMIT ?", limit).toArray();
		return rows.flatMap((row) => {
			const summary = this.summaryOf(row);
			return summary ? [summary] : [];
		});
	}

	async countPendingApprovals(): Promise<number> {
		this.expireDraftlessApprovals();
		return this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending'").one().n;
	}

	async getApproval(id: string): Promise<ApprovalDetail | null> {
		this.expireDraftlessApprovals();
		const row = this.approvalRow(id);
		if (!row) return null;
		// A fresh preview is what the person is about to approve; bind to that.
		return this.detailOf(await this.refreshApprovalBinding(row));
	}

	/**
	 * Holds a token's send for a person. One draft has at most one pending approval:
	 * asking twice returns the same one, so a retrying agent doesn't create a queue.
	 */
	async requestApproval(input: { draftId: string; requestedBy: string; requestedByToken: string | null }): Promise<Result<ApprovalDetail>> {
		const draft = this.readDraft(input.draftId);
		if (!draft) return fail("not_found", "Draft not found");
		const existing = this.sql
			.exec<ApprovalRow>("SELECT * FROM approvals WHERE draft_id = ? AND status = 'pending'", input.draftId)
			.toArray()[0];
		if (existing) return ok(this.detailOf(await this.refreshApprovalBinding(existing))!);
		const row: ApprovalRow = {
			id: crypto.randomUUID(),
			draft_id: input.draftId,
			status: "pending",
			requested_by: input.requestedBy,
			requested_by_token: input.requestedByToken,
			created_at: Date.now(),
			decided_by: null,
			decided_at: null,
			error: null,
			content_binding: await this.contentBinding(input.draftId),
		};
		this.sql.exec(
			`INSERT INTO approvals (id, draft_id, status, requested_by, requested_by_token, created_at, decided_by, decided_at, error, content_binding)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			row.id,
			row.draft_id,
			row.status,
			row.requested_by,
			row.requested_by_token,
			row.created_at,
			row.decided_by,
			row.decided_at,
			row.error,
			row.content_binding,
		);
		const detail = this.detailOf(row)!;
		const mailboxId = this.ctx.id.name;
		if (mailboxId) {
			const own = await this.ownAddresses();
			if (own) {
				// Waiting keeps a test (and an agent's response) honest about whether
				// the notification went out; notifyApproval never throws.
				await notifyApproval(
					this.env,
					{ id: mailboxId, address: own.address },
					{ id: row.id, threadId: detail.threadId, subject: detail.subject, to: detail.to },
				);
			}
		}
		this.emitEvent(
			"approval.requested",
			row.draft_id,
			{ approvalId: row.id, requestedBy: row.requested_by_token ?? row.requested_by },
			row.id,
		);
		this.flushWebhooksSoon();
		return ok(detail);
	}

	/** Editing a pending approval edits the draft behind it, so preview and send agree. */
	async updateApprovalDraft(
		id: string,
		fields: Partial<DraftFields>,
		expectedBinding?: string,
	): Promise<Result<ApprovalDetail>> {
		const row = this.approvalRow(id);
		if (!row) return fail("not_found", "Approval not found");
		if (row.status !== "pending") return fail("conflict", "This send was already decided");
		const draft = this.readDraft(row.draft_id);
		if (!draft) {
			this.decide(id, "rejected", row.decided_by ?? row.requested_by, "The draft no longer exists");
			return fail("conflict", "The draft no longer exists");
		}
		// An edit must start from what the person saw, not from a concurrent rewrite.
		if (expectedBinding !== undefined) {
			const current = await this.contentBinding(row.draft_id);
			if (!row.content_binding || expectedBinding !== row.content_binding || current !== row.content_binding) {
				return fail("conflict", "This send changed since you reviewed it. Open it again before editing.");
			}
		}
		const updated = await this.updateDraft(row.draft_id, {
			to: fields.to ?? draft.to,
			cc: fields.cc ?? draft.cc,
			bcc: fields.bcc ?? draft.bcc,
			subject: fields.subject ?? draft.subject,
			html: fields.html ?? draft.html,
			trackOpens: fields.trackOpens,
		});
		if (!updated.ok) return updated;
		// The edit is now the reviewed content; return its new identity.
		return ok(this.detailOf(await this.refreshApprovalBinding(row))!);
	}

	/**
	 * Sends the draft only when it is still exactly what the person reviewed.
	 * A changed recipient, body, subject, tracking choice or attachment set is a
	 * conflict, so a token can never substitute a message after the preview.
	 */
	async approveApproval(
		id: string,
		options: { decidedBy: string; expectedBinding?: string; trackingOrigin?: string | null },
	): Promise<Result<SendResult>> {
		const row = this.approvalRow(id);
		if (!row) return fail("not_found", "Approval not found");
		if (row.status !== "pending") return fail("conflict", "This send was already decided");
		if (!this.readDraft(row.draft_id)) {
			this.decide(id, "rejected", options.decidedBy, "The draft no longer exists");
			return fail("conflict", "The draft no longer exists");
		}
		const binding = await this.contentBinding(row.draft_id);
		if (
			!options.expectedBinding ||
			!row.content_binding ||
			options.expectedBinding !== row.content_binding ||
			binding !== row.content_binding
		) {
			return fail("conflict", "This send changed since you reviewed it. Open it again before approving.");
		}
		// Capture the content that passed the check, then re-check it inside the send
		// transaction so a save that interleaves after this await cannot be sent.
		const draftVersion = this.sql.exec<{ version: number }>("SELECT version FROM messages WHERE id = ?", row.draft_id).one().version;
		const expectedAttachments = this.sql
			.exec<{ id: string }>("SELECT id FROM attachments WHERE message_id = ? ORDER BY id", row.draft_id)
			.toArray()
			.map((a) => a.id)
			.join(",");
		const result = await this.sendDraft(row.draft_id, {
			trackingOrigin: options.trackingOrigin,
			queuedBy: options.decidedBy,
			expectedVersion: draftVersion,
			expectedAttachments,
		});
		this.decide(id, result.ok ? "sent" : "failed", options.decidedBy, result.ok ? null : result.message);
		return result;
	}

	/** Refuses a held send and discards the draft it was going to send. */
	async rejectApproval(id: string, decidedBy: string, note: string | null = null): Promise<Result<null>> {
		const row = this.approvalRow(id);
		if (!row) return fail("not_found", "Approval not found");
		if (row.status !== "pending") return fail("conflict", "This send was already decided");
		this.decide(id, "rejected", decidedBy, note);
		if (this.readDraft(row.draft_id)) await this.discardDraft(row.draft_id);
		return ok(null);
	}

	// ---- Sending ---------------------------------------------------------------

	/** IDs being handed to Email Service right now; they can't be cancelled. */
	private inFlight = new Set<string>();

	/**
	 * Moves a draft to the Outbox. It goes out after the mailbox's undo-send
	 * delay (via the alarm), or at `at` when the user scheduled it.
	 */
	async sendDraft(
		id: string,
		options: {
			at?: number;
			trackingOrigin?: string | null;
			queuedBy?: string;
			/** The draft version the approver saw; checked inside the send transaction. */
			expectedVersion?: number;
			/** The attachment id list the approver saw; checked inside the send transaction. */
			expectedAttachments?: string;
		} = {},
	): Promise<Result<SendResult>> {
		const problem = this.draftProblem(id);
		if (problem) return problem;
		const row = this.draftRow(id)!;
		// The alias a draft sends from may have been removed since it was saved.
		const own = await this.ownAddresses();
		if (own) {
			const from = normalizeAddress(row.from_address);
			if (from !== own.address && !own.aliases.includes(from)) {
				return fail("invalid", "This draft's From address is no longer one of this mailbox's addresses");
			}
		}
		const { at, trackingOrigin } = options;
		const recipients = [...JSON.parse(row.to), ...JSON.parse(row.cc), ...JSON.parse(row.bcc)] as EmailAddress[];
		if (!recipients.length) return fail("invalid", "Add at least one recipient");
		if (recipients.length > SEND_LIMITS.recipients) return fail("invalid", `At most ${SEND_LIMITS.recipients} recipients per message`);
		if (trackingOrigin && !row.html_body?.trim()) return fail("invalid", "Open tracking needs an HTML body");
		if (at !== undefined) {
			const now = Date.now();
			if (at <= now) return fail("invalid", "Pick a time in the future");
			if (at > now + MAX_SCHEDULE_MS) return fail("invalid", "Messages can be scheduled at most a year ahead");
		}

		const { undoSendSeconds } = await this.getSettings();
		const sendAt = at ?? Date.now() + undoSendSeconds * 1000;
		let raced = false;
		this.ctx.storage.transactionSync(() => {
			// The approval preview and the send must see the same content. Version
			// changes on a body/recipient/subject edit; attachment ids change on an
			// add or remove. Both are checked here, after every await above.
			if (options.expectedVersion !== undefined || options.expectedAttachments !== undefined) {
				const currentVersion = this.sql.exec<{ version: number }>("SELECT version FROM messages WHERE id = ?", id).one().version;
				const currentAttachments = this.sql
					.exec<{ id: string }>("SELECT id FROM attachments WHERE message_id = ? ORDER BY id", id)
					.toArray()
					.map((a) => a.id)
					.join(",");
				if (
					(options.expectedVersion !== undefined && currentVersion !== options.expectedVersion) ||
					(options.expectedAttachments !== undefined && currentAttachments !== options.expectedAttachments)
				) {
					raced = true;
					return;
				}
			}
			this.sql.exec("DELETE FROM message_labels WHERE message_id = ? AND label_id = 'DRAFT'", id);
			this.sql.exec("INSERT OR IGNORE INTO message_labels (message_id, label_id) VALUES (?, 'OUTBOX')", id);
			this.sql.exec(
				"UPDATE messages SET send_at = ?, send_error = NULL, send_attempts = 0, tracking_origin = ?, queued_by = ? WHERE id = ?",
				sendAt,
				trackingOrigin ?? null,
				// Who asked for the send, so delivery can re-check they still have access.
				options.queuedBy ? normalizeAddress(options.queuedBy) : null,
				id,
			);
			this.settlePendingApprovals(id, "sent", options.queuedBy ?? null);
			this.recordDeliveryEvent({ messageId: id, type: "queued", source: "send", metadata: { sendAt } });
			this.refreshThreadLabels(row.thread_id);
		});
		if (raced) return fail("conflict", "This send changed since you reviewed it. Open it again before approving.");
		this.broadcast({ type: "threads.changed", threadIds: [row.thread_id] });

		if (at === undefined && undoSendSeconds === 0) {
			const result = await this.deliver(id);
			await this.scheduleAlarm();
			return result;
		}
		await this.scheduleAlarm();
		return ok({
			status: at === undefined ? "queued" : "scheduled",
			draftId: id,
			threadId: row.thread_id,
			sendAt,
			tracking: trackingOrigin ? "on" : "off",
		});
	}

	/** Undo send: returns a queued message to Drafts, unless it's already on its way. */
	async cancelSend(id: string): Promise<Result<DraftDetail>> {
		const row = this.draftRow(id);
		if (!row) return fail("not_found", "Message not found");
		const labels = row.label_ids?.split(",") ?? [];
		if (labels.includes(SystemLabel.DRAFT)) return ok(this.readDraft(id)!);
		if (!labels.includes(SystemLabel.OUTBOX) || this.inFlight.has(id)) return fail("conflict", "Too late: the message has been sent");

		this.ctx.storage.transactionSync(() => {
			this.sql.exec("DELETE FROM message_labels WHERE message_id = ? AND label_id = 'OUTBOX'", id);
			this.sql.exec("INSERT OR IGNORE INTO message_labels (message_id, label_id) VALUES (?, 'DRAFT')", id);
			this.sql.exec("UPDATE messages SET send_at = NULL, send_error = NULL, tracking_origin = NULL, queued_by = NULL WHERE id = ?", id);
			this.refreshThreadLabels(row.thread_id);
		});
		await this.scheduleAlarm();
		this.broadcast({ type: "threads.changed", threadIds: [row.thread_id] });
		return ok(this.readDraft(id)!);
	}

	/**
	 * Parks queued sends before authority is withdrawn: all of them when the mailbox
	 * is deleted, or just one sender's when that member is removed. Returns how many
	 * messages went back to Drafts.
	 */
	async cancelQueuedSends(userEmail?: string): Promise<number> {
		const email = userEmail ? normalizeAddress(userEmail) : null;
		const rows = this.sql
			.exec<{ id: string }>(
				`SELECT m.id FROM messages m JOIN message_labels ml ON ml.message_id = m.id AND ml.label_id = 'OUTBOX'
				 ${email ? "WHERE m.queued_by = ?" : ""}`,
				...(email ? [email] : []),
			)
			.toArray();
		for (const { id } of rows) this.parkOutbox(id, "Sending was cancelled: access to this mailbox was withdrawn");
		if (rows.length) await this.scheduleAlarm();
		return rows.length;
	}

	/** Moves a queued message back to Drafts, recording why it wasn't sent. */
	private parkOutbox(id: string, reason: string): void {
		const threadId = this.ctx.storage.transactionSync(() => {
			const row = this.sql.exec<{ thread_id: string }>("SELECT thread_id FROM messages WHERE id = ?", id).toArray()[0];
			if (!row) return null;
			this.sql.exec("DELETE FROM message_labels WHERE message_id = ? AND label_id = 'OUTBOX'", id);
			this.sql.exec("INSERT OR IGNORE INTO message_labels (message_id, label_id) VALUES (?, 'DRAFT')", id);
			this.sql.exec(
				"UPDATE messages SET send_at = NULL, tracking_origin = NULL, queued_by = NULL, send_error = ? WHERE id = ?",
				reason,
				id,
			);
			this.refreshThreadLabels(row.thread_id);
			return row.thread_id;
		});
		if (threadId) this.broadcast({ type: "threads.changed", threadIds: [threadId] });
	}

	/**
	 * One alarm serves everything time-based: sending after the undo window,
	 * waking snoozed conversations, and emptying old Trash/Spam. Each run does
	 * what's due and re-arms for the earliest next thing.
	 */
	async alarm(): Promise<void> {
		await this.recheckSockets();
		const woken = this.wakeSnoozes();
		if (woken.length) await this.notifySnoozeWake(woken);
		this.pruneOutbox();
		this.pruneIdempotency();
		this.pruneDeliveryEvents();
		await this.purgeExpired();
		await this.runRetention().catch((err) => console.warn("Retention pass failed", String(err)));
		const due = this.sql
			.exec<{ id: string }>(
				`SELECT m.id FROM messages m JOIN message_labels ml ON ml.message_id = m.id AND ml.label_id = 'OUTBOX'
				 WHERE m.send_at <= ? ORDER BY m.send_at LIMIT ?`,
				Date.now(),
				SEND_BATCH,
			)
			.toArray();
		for (const { id } of due) await this.deliver(id);
		// A few personalized copies at a time; the next alarm carries on where this one stopped.
		await this.processMailMergeBatch().catch((err) => console.warn("Mail merge batch failed", String(err)));
		// Abandoned uploads are aborted with their multipart parts, then a bounded
		// import slice runs; its status re-arms the alarm for the rest.
		await this.expireStalledUploads().catch((err) => console.warn("Import upload cleanup failed", String(err)));
		await this.processImportBatch().catch((err) => console.warn("Import batch failed", String(err)));
		await this.flushWebhookEvents().catch((err) => console.warn("Webhook fan-out failed", String(err)));
		await this.scheduleAlarm();
	}

	private async scheduleAlarm(immediateMerge = false): Promise<void> {
		const { send, snooze, purge, outbox, importing, uploading, merging } = this.sql
			.exec<{
				send: number | null;
				snooze: number | null;
				purge: number | null;
				outbox: number | null;
				importing: number;
				uploading: number | null;
				merging: number;
			}>(
				`SELECT
					(SELECT MIN(m.send_at) FROM messages m JOIN message_labels ml ON ml.message_id = m.id AND ml.label_id = 'OUTBOX') AS send,
					(SELECT MIN(until) FROM snoozes) AS snooze,
					(SELECT MIN(coalesce(added_at, 0)) FROM message_labels WHERE label_id IN ('TRASH', 'SPAM')) AS purge,
					(SELECT MIN(created_at) FROM outbox_events) AS outbox,
					EXISTS (SELECT 1 FROM imports WHERE status IN ('queued', 'running')) AS importing,
					(SELECT MIN(created_at) FROM imports WHERE status = 'uploading') AS uploading,
					EXISTS (
						SELECT 1 FROM mail_merges m
						WHERE m.cancelled_at IS NULL
						  AND EXISTS (SELECT 1 FROM mail_merge_recipients r WHERE r.merge_id = m.id AND r.message_id IS NULL)
					) AS merging`,
			)
			.one();
		// Retention is off unless a policy exists and is enabled; then it runs daily,
		// or a minute later while a long cleanup still has batches left.
		const retentionRow = this.sql.exec<{ value: string }>("SELECT value FROM settings WHERE key = 'retention'").toArray()[0];
		let retentionNext: number | null = null;
		if (retentionRow) {
			try {
				const policy = { ...DEFAULT_RETENTION, ...(JSON.parse(retentionRow.value) as Partial<RetentionSettings>) };
				if (policy.enabled) {
					const pending = this.retentionMeta<boolean>("pending", false);
					const lastRun = this.retentionMeta<number>("last_run", 0);
					retentionNext = pending ? Date.now() + RETENTION_RETRY_MS : Math.max(lastRun + RETENTION_INTERVAL_MS + RETENTION_RETRY_MS, Date.now());
				}
			} catch {
				// A damaged policy row must not stop mail delivery; retention stays off.
			}
		}
		const times = [
			send,
			snooze,
			purge === null ? null : purge + RETENTION_MS,
			// Come back to prune the webhook outbox once its oldest row is a day old.
			outbox === null ? null : outbox + OUTBOX_RETENTION_MS + 60_000,
			// Run the next import slice now; the job re-arms itself until it finishes.
			importing ? Date.now() : null,
			// Abort an upload nobody finished, together with its multipart parts.
			uploading === null ? null : uploading + IMPORT_UPLOAD_TTL_MS,
			// The first batch runs a moment from now, so it still goes out at once
			// without racing the request; later batches are spaced so a long list
			// doesn't go out in one burst.
			merging ? Date.now() + (immediateMerge ? MERGE_FIRST_BATCH_DELAY_MS : MERGE_INTERVAL_MS) : null,
			retentionNext,
			// While a reader is connected, re-check its access on a timer.
			this.ctx.getWebSockets().length ? Date.now() + SOCKET_RECHECK_MS : null,
		].filter((t): t is number => t !== null);
		if (!times.length) {
			await this.ctx.storage.deleteAlarm();
			return;
		}
		const next = Math.max(Math.min(...times), Date.now());
		// Avoid a storage write when the alarm is already set for that moment.
		if ((await this.ctx.storage.getAlarm()) !== next) await this.ctx.storage.setAlarm(next);
	}

	/** Hands one Outbox message to Email Service and files the outcome. */
	private async deliver(id: string): Promise<Result<SendResult>> {
		if (this.inFlight.has(id)) return fail("conflict", "Already sending");
		const row = this.draftRow(id);
		if (!row?.label_ids?.split(",").includes(SystemLabel.OUTBOX)) return fail("not_found", "Nothing to send");

		// Sending is an authority claim, so re-check it at delivery time and not only when
		// the message was queued: the mailbox may be gone, or the sender may have lost access.
		const mailboxId = this.ctx.id.name;
		const registry = getRegistry(this.env);
		const entry = mailboxId ? await registry.getMailbox(mailboxId) : null;
		if (!mailboxId || !entry) {
			this.parkOutbox(id, "The mailbox was deleted");
			return fail("not_found", "The mailbox was deleted");
		}
		if (row.queued_by) {
			const role = await registry.roleFor(mailboxId, row.queued_by, await this.isAdminAddress(row.queued_by));
			if (!role || role === "viewer") {
				this.parkOutbox(id, "The sender no longer has access to this mailbox");
				return fail("rejected", "The sender no longer has access to this mailbox");
			}
		}
		// The From address was checked when the draft was saved and queued; an
		// alias may have moved to another mailbox while this send waited.
		const fromAddress = normalizeAddress(row.from_address);
		if (fromAddress !== normalizeAddress(entry.address) && !entry.aliases.includes(fromAddress)) {
			this.parkOutbox(id, "This message's From address is no longer one of this mailbox's addresses");
			return fail("rejected", "This message's From address is no longer one of this mailbox's addresses");
		}

		this.inFlight.add(id);
		const attempt = row.send_attempts + 1;
		this.sql.exec("UPDATE messages SET send_at = ?, send_attempts = ? WHERE id = ?", Date.now() + SEND_LEASE_MS, attempt, id);
		try {
			let trackingUrl: string | null = null;
			let linkWrapper: OutgoingMessage["linkWrapper"];
			if (row.tracking_origin && mailboxId && isTrackingReady(this.env)) {
				const origin = row.tracking_origin;
				const secret = this.env.TRACKING_SECRET;
				const token = await signTrackingToken(secret, mailboxId, id);
				trackingUrl = trackingPixelUrl(origin, mailboxId, id, token);
				// Written into the HTML part only, after the pixel; the stored copy stays clean.
				linkWrapper = async (url: string) => {
					const signature = await signClickToken(secret, mailboxId, id, url);
					return clickTrackingUrl(origin, mailboxId, id, signature, url);
				};
			}
			const settings = await this.getSettings(row.queued_by ?? undefined);
			const fromAddress = normalizeAddress(row.from_address);
			const aliasIdentity = entry.aliases.includes(fromAddress) ? settings.aliasIdentities[fromAddress] : undefined;
			const replyTo = aliasIdentity?.replyTo ? { name: "", address: normalizeAddress(aliasIdentity.replyTo) } : null;
			const outgoing: OutgoingMessage = {
				// The directory is authoritative: a renamed alias changes a saved draft's name too.
				from: {
					name: entry.aliasNames?.[row.from_address] || entry.displayName || row.from_name || "",
					address: row.from_address,
				},
				replyTo,
				to: JSON.parse(row.to),
				cc: JSON.parse(row.cc),
				bcc: JSON.parse(row.bcc),
				subject: row.subject,
				html: row.html_body ?? "",
				text: row.text_body ?? "",
				trackingUrl,
				linkWrapper,
				inReplyTo: row.in_reply_to,
				references: JSON.parse(row.references ?? "[]"),
				attachments: this.sql
					.exec<AttachmentRow>("SELECT * FROM attachments WHERE message_id = ? ORDER BY rowid", id)
					.toArray()
					.map((a) => ({ filename: a.filename, mimeType: a.mime_type, disposition: a.disposition, contentId: a.content_id, r2Key: a.r2_key })),
			};
			const { messageId } = await transport.send(this.env, await buildEmail(this.env, outgoing));

			const now = Date.now();
			const providerMessageId = normalizeMessageId(messageId);
			// The provider names only its own Message-ID in delivery events. Record
			// the mailbox mapping before the ledger write so a fast event can find it.
			if (providerMessageId && mailboxId) {
				try {
					await getRegistry(this.env).recordProviderMessage(providerMessageId, mailboxId, id);
				} catch (err) {
					console.warn("Could not record the provider message mapping", String(err));
				}
			}
			// Keep a raw copy for "Show original" and raw downloads. Email Service
			// does not return the message it built, so rebuild it from what was sent.
			let storedRawKey: string | null = null;
			try {
				const raw = await buildRawMime(this.env, outgoing, { date: now, messageId: providerMessageId });
				const rawKey = messageKeys(mailboxId, id).raw;
				await this.env.BUCKET.put(rawKey, raw, { httpMetadata: { contentType: "message/rfc822" } });
				storedRawKey = rawKey;
			} catch (err) {
				console.warn("Could not store the sent raw copy", String(err));
			}
			this.ctx.storage.transactionSync(() => {
				this.sql.exec("DELETE FROM message_labels WHERE message_id = ? AND label_id = 'OUTBOX'", id);
				this.sql.exec("INSERT OR IGNORE INTO message_labels (message_id, label_id) VALUES (?, 'SENT')", id);
				this.sql.exec(
					`UPDATE messages SET message_id = ?, sent_at = ?, received_at = ?, send_at = NULL, send_error = NULL, tracking_origin = ?, queued_by = NULL,
					 reply_to = ?, raw_key = coalesce(?, raw_key)
					 WHERE id = ?`,
					providerMessageId,
					now,
					now,
					trackingUrl ? row.tracking_origin : null,
					JSON.stringify(replyTo ? [replyTo] : []),
					storedRawKey,
					id,
				);
				this.recordDeliveryEvent({
					messageId: id,
					type: "sent",
					source: "send",
					metadata: providerMessageId ? { messageId: providerMessageId } : null,
					occurredAt: now,
				});
				this.recordContacts([...outgoing.to, ...outgoing.cc, ...outgoing.bcc], "sent", now);
				this.recomputeThread(row.thread_id);
			});
			this.broadcast({ type: "threads.changed", threadIds: [row.thread_id] });
			this.flushWebhooksSoon();
			return ok({ status: "sent", draftId: id, threadId: row.thread_id, sendAt: now, tracking: trackingUrl ? "on" : "off" });
		} catch (err) {
			const error = describeSendError(err);
			console.warn("Send failed", { id, code: error.code, attempt });
			const retryIn = error.retryable ? RETRY_DELAYS_MS[attempt - 1] : undefined;
			this.ctx.storage.transactionSync(() => {
				if (retryIn !== undefined) {
					this.sql.exec("UPDATE messages SET send_at = ?, send_error = ? WHERE id = ?", Date.now() + retryIn, error.message, id);
					// A temporary failure is not an outcome yet: the alarm retries it.
					this.recordDeliveryEvent({
						messageId: id,
						type: "soft_bounced",
						source: "send",
						errorCause: error.code,
						errorDetail: error.message,
						metadata: { attempt },
					});
					return;
				}
				// Give up: back to Drafts so the sender can fix it and try again.
				this.sql.exec("DELETE FROM message_labels WHERE message_id = ? AND label_id = 'OUTBOX'", id);
				this.sql.exec("INSERT OR IGNORE INTO message_labels (message_id, label_id) VALUES (?, 'DRAFT')", id);
				this.sql.exec("UPDATE messages SET send_at = NULL, send_error = ?, tracking_origin = NULL, queued_by = NULL WHERE id = ?", error.message, id);
				this.recordDeliveryEvent({
					messageId: id,
					type: "failed",
					source: "send",
					errorCause: error.code,
					errorDetail: error.message,
					metadata: { attempt },
				});
				this.refreshThreadLabels(row.thread_id);
			});
			this.broadcast({ type: "threads.changed", threadIds: [row.thread_id] });
			this.flushWebhooksSoon();
			if (retryIn !== undefined) return fail("unavailable", `${error.message} It will be retried automatically.`);
			this.broadcast({ type: "send.failed", draftId: id, threadId: row.thread_id, subject: row.subject, error: error.message });
			return fail("rejected", error.message);
		} finally {
			this.inFlight.delete(id);
		}
	}

	// ---- Mail merge ------------------------------------------------------------

	/**
	 * Starts a personalized send: one message per recipient, created a few at a
	 * time by the alarm so a large list is paced rather than blasted out.
	 */
	async createMailMerge(input: { sender: EmailAddress; actor: string; request: CreateMailMergeRequest }): Promise<Result<MailMerge>> {
		const { request } = input;
		const subject = request.subject.replace(/[\r\n]+/g, " ").trim();
		if (!subject) return fail("invalid", "Add a subject for the merge");
		if (subject.length > 200) return fail("invalid", "The subject can be at most 200 characters");
		const html = request.html.trim();
		if (!html) return fail("invalid", "Add a message body");
		if (html.length > 200_000) return fail("invalid", "The message is too long for a mail merge");

		const recipients: { name: string; address: string; company: string }[] = [];
		const seen = new Set<string>();
		for (const person of request.recipients) {
			const address = normalizeAddress(person.address ?? "");
			if (!address) continue;
			if (!isValidAddress(address)) return fail("invalid", `"${address}" isn't a valid email address`);
			if (seen.has(address)) continue;
			seen.add(address);
			recipients.push({ name: (person.name ?? "").trim(), address, company: "" });
		}
		if (!recipients.length) return fail("invalid", "Add at least one recipient");
		if (recipients.length > 500) return fail("invalid", "A mail merge can have at most 500 recipients");
		// Bound the work a burst of create calls can queue at once. The merge's
		// own 30-second pacing is the primary rate control.
		const pendingCopies = this.sql
			.exec<{ n: number }>(
				`SELECT COUNT(*) AS n FROM mail_merge_recipients r
				 JOIN mail_merges m ON m.id = r.merge_id
				 WHERE m.cancelled_at IS NULL AND r.message_id IS NULL`,
			)
			.one().n;
		if (pendingCopies + recipients.length > MAX_PENDING_MERGE_RECIPIENTS) {
			return fail("invalid", "Too much mail is already waiting for merge delivery; let it finish first");
		}

		const { defaultFrom } = await this.getSettings(input.actor);
		const chosenFrom = await this.chosenFrom(request.from ?? defaultFrom ?? undefined);
		if (!chosenFrom.ok) return chosenFrom;

		// Company is the only placeholder that lives in the address book.
		const companies = this.sql
			.exec<{ address: string; company: string }>(
				`SELECT e.address, b.company FROM address_book_emails e JOIN address_book b ON b.id = e.contact_id
				 WHERE e.address IN (SELECT value FROM json_each(?))`,
				JSON.stringify(recipients.map((r) => r.address)),
			)
			.toArray();
		for (const row of companies) {
			const person = recipients.find((r) => r.address === row.address);
			if (person) person.company = row.company;
		}

		const id = crypto.randomUUID();
		const now = Date.now();
		this.ctx.storage.transactionSync(() => {
			this.sql.exec(
				"INSERT INTO mail_merges (id, subject, html, from_address, from_name, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
				id,
				subject,
				html,
				chosenFrom.value.address,
				chosenFrom.value.name || input.sender.name,
				normalizeAddress(input.actor),
				now,
			);
			recipients.forEach((person, position) =>
				this.sql.exec(
					"INSERT INTO mail_merge_recipients (merge_id, address, name, company, position) VALUES (?, ?, ?, ?, ?)",
					id,
					person.address,
					person.name,
					person.company,
					position,
				),
			);
		});
		// The alarm sends the first batch a moment later and paces the rest; an
		// interactive request never drives a burst of sends (and a retry can't pump
		// extra batches).
		await this.scheduleAlarm(true);
		return ok(this.readMailMerge(id)!);
	}

	async listMailMerges(): Promise<MailMergeSummary[]> {
		return this.sql
			.exec<{ id: string }>("SELECT id FROM mail_merges ORDER BY created_at DESC LIMIT 50")
			.toArray()
			.map((row) => this.readMailMerge(row.id))
			.filter((merge): merge is MailMerge => !!merge)
			.map((merge) => ({
				id: merge.id,
				subject: merge.subject,
				total: merge.total,
				sent: merge.sent,
				pending: merge.pending,
				sending: merge.sending,
				failed: merge.failed,
				cancelled: merge.cancelled,
				createdAt: merge.createdAt,
				cancelledAt: merge.cancelledAt,
				status: merge.status,
			}));
	}

	async getMailMerge(id: string): Promise<MailMerge | null> {
		return this.readMailMerge(id);
	}

	/** Stops a merge: recipients not yet sent are cancelled and their messages removed. */
	async cancelMailMerge(id: string): Promise<Result<MailMerge>> {
		const merge = this.readMailMerge(id);
		if (!merge) return fail("not_found", "Mail merge not found");
		if (merge.cancelledAt !== null) return ok(merge);
		const removable = this.sql
			.exec<{ id: string }>(
				`SELECT r.message_id AS id FROM mail_merge_recipients r
				 WHERE r.merge_id = ? AND r.message_id IS NOT NULL
				   AND NOT EXISTS (SELECT 1 FROM message_labels ml WHERE ml.message_id = r.message_id AND ml.label_id = 'SENT')`,
				id,
			)
			.toArray()
			.map((row) => row.id)
			.filter((messageId) => !this.inFlight.has(messageId));
		const { ids, keys } = this.ctx.storage.transactionSync(() => {
			this.sql.exec("UPDATE mail_merges SET cancelled_at = ? WHERE id = ?", Date.now(), id);
			return this.deleteMessages(removable);
		});
		for (let i = 0; i < keys.length; i += 1000) await this.env.BUCKET.delete(keys.slice(i, i + 1000));
		if (ids.length) this.broadcast({ type: "threads.changed", threadIds: ids });
		return ok(this.readMailMerge(id)!);
	}

	private readMailMerge(id: string): MailMerge | null {
		const merge = this.sql
			.exec<{
				id: string;
				subject: string;
				created_at: number;
				cancelled_at: number | null;
			}>("SELECT id, subject, created_at, cancelled_at FROM mail_merges WHERE id = ?", id)
			.toArray()[0];
		if (!merge) return null;
		const recipients: MailMergeRecipient[] = this.sql
			.exec<{
				name: string;
				address: string;
				message_id: string | null;
				error: string | null;
				sent: number;
				outbox: number;
			}>(
				`SELECT r.name, r.address, r.message_id,
					(SELECT send_error FROM messages x WHERE x.id = r.message_id) AS error,
					EXISTS (SELECT 1 FROM message_labels ml WHERE ml.message_id = r.message_id AND ml.label_id = 'SENT') AS sent,
					EXISTS (SELECT 1 FROM message_labels ml WHERE ml.message_id = r.message_id AND ml.label_id = 'OUTBOX') AS outbox
				 FROM mail_merge_recipients r WHERE r.merge_id = ? ORDER BY r.position`,
				id,
			)
			.toArray()
			.map((row) => {
				let status: MailMergeRecipient["status"];
				if (row.sent) status = "sent";
				else if (merge.cancelled_at !== null) status = "cancelled";
				else if (!row.message_id) status = "pending";
				else if (row.outbox) status = "sending";
				else status = "failed";
				return { name: row.name, address: row.address, status, error: row.error };
			});
		const count = (status: MailMergeRecipient["status"]) => recipients.filter((r) => r.status === status).length;
		const sent = count("sent");
		const pending = count("pending");
		const sending = count("sending");
		const failed = count("failed");
		const cancelled = count("cancelled");
		return {
			id: merge.id,
			subject: merge.subject,
			total: recipients.length,
			sent,
			pending,
			sending,
			failed,
			cancelled,
			createdAt: merge.created_at,
			cancelledAt: merge.cancelled_at,
			status: merge.cancelled_at !== null ? "cancelled" : pending + sending > 0 ? "running" : "done",
			recipients,
		};
	}

	/** One alarm's worth of personalized sends from the oldest running merge. */
	private async processMailMergeBatch(): Promise<void> {
		const merge = this.sql
			.exec<{ id: string; subject: string; html: string; from_address: string; from_name: string; created_by: string | null }>(
				`SELECT m.* FROM mail_merges m
				 WHERE m.cancelled_at IS NULL
				   AND EXISTS (SELECT 1 FROM mail_merge_recipients r WHERE r.merge_id = m.id AND r.message_id IS NULL)
				 ORDER BY m.created_at LIMIT 1`,
			)
			.toArray()[0];
		if (!merge) return;
		const recipients = this.sql
			.exec<{ address: string; name: string; company: string }>(
				"SELECT address, name, company FROM mail_merge_recipients WHERE merge_id = ? AND message_id IS NULL ORDER BY position LIMIT ?",
				merge.id,
				MERGE_BATCH,
			)
			.toArray();
		for (const recipient of recipients) {
			const cancelled = this.sql.exec("SELECT cancelled_at FROM mail_merges WHERE id = ?", merge.id).toArray()[0] as
				| { cancelled_at: number | null }
				| undefined;
			if (!cancelled || cancelled.cancelled_at !== null) break;
			await this.sendMergeRecipient(merge, recipient);
		}
	}

	/** Builds and sends one personalized copy, reusing the ordinary send path. */
	private async sendMergeRecipient(
		merge: { id: string; subject: string; html: string; from_address: string; from_name: string; created_by: string | null },
		recipient: { address: string; name: string; company: string },
	): Promise<void> {
		const person = { name: recipient.name, address: recipient.address, company: recipient.company };
		const subject = renderMergeTemplate(merge.subject, person)
			.replace(/[\r\n]+/g, " ")
			.slice(0, SEND_LIMITS.subjectChars);
		const html = renderMergeHtml(merge.html, person);
		const id = crypto.randomUUID();
		const now = Date.now();
		const fields: DraftFields = {
			to: [{ name: recipient.name, address: recipient.address }],
			cc: [],
			bcc: [],
			subject,
			html,
			trackOpens: false,
		};
		this.ctx.storage.transactionSync(() => {
			const threadId = this.createThread(fields);
			this.insertMessage(threadId, {
				id,
				messageId: null,
				inReplyTo: null,
				references: [],
				...fields,
				from: { name: merge.from_name, address: merge.from_address },
				replyTo: [],
				sentAt: now,
				receivedAt: now,
				text: htmlToText(html).slice(0, TEXT_LIMIT),
				htmlKey: null,
				rawKey: null,
				size: html.length,
				authResults: null,
				attachments: [],
				labelIds: [SystemLabel.OUTBOX],
			});
			this.sql.exec(
				"UPDATE messages SET send_at = ?, track_opens = 0, queued_by = ? WHERE id = ?",
				now,
				merge.created_by ? normalizeAddress(merge.created_by) : null,
				id,
			);
			this.sql.exec(
				"UPDATE mail_merge_recipients SET message_id = ? WHERE merge_id = ? AND address = ?",
				id,
				merge.id,
				recipient.address,
			);
			this.recomputeThread(threadId);
		});
		await this.deliver(id);
	}

	// ---- Delivery ledger -------------------------------------------------------

	/**
	 * Appends one ledger row and keeps `messages.delivery_status` in step.
	 *
	 * Every writer goes through here. A `dedupeKey` makes a redelivered provider
	 * event a no-op (the partial unique index enforces it too). Engagement events
	 * are recorded but never change the status. Call inside a transaction.
	 */
	private recordDeliveryEvent(input: {
		messageId: string;
		type: DeliveryEventType;
		source: DeliverySource;
		recipient?: string | null;
		url?: string | null;
		errorCause?: string | null;
		errorDetail?: string | null;
		metadata?: Record<string, unknown> | null;
		occurredAt?: number;
		dedupeKey?: string | null;
		/** Batch writers recompute once after inserting several events. */
		deferStatus?: boolean;
	}): string | null {
		const eventId = crypto.randomUUID();
		const inserted = this.sql.exec(
			`INSERT OR IGNORE INTO delivery_events
				(id, email_id, type, source, recipient, url, error_cause, error_detail, metadata, occurred_at, dedupe_key)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			eventId,
			input.messageId,
			input.type,
			input.source,
			input.recipient ?? null,
			input.url ?? null,
			input.errorCause ?? null,
			input.errorDetail ?? null,
			input.metadata ? JSON.stringify(input.metadata) : null,
			input.occurredAt ?? Date.now(),
			input.dedupeKey ?? null,
		).rowsWritten;
		if (!inserted) return null;

		// A webhook event is keyed by the ledger row, so redelivering a ledger row
		// (a provider event, a duplicated DSN) can't produce a second webhook.
		const webhookType = DELIVERY_WEBHOOK_TYPES[input.type];
		if (webhookType) {
			const detail: WebhookEventDetail = {};
			if (input.recipient) detail.recipient = input.recipient;
			if (input.type === "clicked" && input.url) detail.url = input.url;
			const providerMessageId = typeof input.metadata?.messageId === "string" ? input.metadata.messageId : undefined;
			if (providerMessageId) detail.providerMessageId = providerMessageId;
			const reason = input.errorDetail ?? input.errorCause;
			if (reason) detail.reason = reason;
			this.emitEvent(webhookType, input.messageId, Object.keys(detail).length ? detail : undefined, eventId);
		}

		if (input.type === "opened" || input.type === "clicked" || input.type === "attachment_downloaded") return eventId;
		if (!input.deferStatus) this.refreshDeliveryStatus(input.messageId);
		return eventId;
	}

	/**
	 * Recomputes a message's status from its current send attempt. Batch writers
	 * call this once after inserting their events instead of once per event.
	 */
	private refreshDeliveryStatus(messageId: string): void {
		// A new send attempt starts at its newest `queued` event; earlier outcomes are
		// history and must not keep a retried message looking failed.
		const events = this.sql
			.exec<Pick<DeliveryEvent, "type" | "occurredAt"> & { occurred_at: number }>(
				`SELECT type, occurred_at FROM delivery_events
				 WHERE email_id = ?1
				   AND rowid >= coalesce((SELECT MAX(rowid) FROM delivery_events WHERE email_id = ?1 AND type = 'queued'), 0)
				 ORDER BY occurred_at, rowid`,
				messageId,
			)
			.toArray()
			.map((row) => ({ type: row.type, occurredAt: row.occurred_at }));
		const status = latestStatus(events);
		this.sql.exec("UPDATE messages SET delivery_status = ? WHERE id = ?", status, messageId);
	}

	// ---- Webhook outbox --------------------------------------------------------

	/**
	 * Appends one event for the webhook fan-out and the `/api/events` stream.
	 * `key` makes the event id stable: a received message's own ID, or a ledger
	 * row's ID, so re-running the same write is idempotent. Call inside a
	 * transaction (every writer here already is).
	 */
	private emitEvent(type: WebhookEventType, messageId: string, detail?: WebhookEventDetail, key?: string): void {
		const row = this.sql
			.exec<{
				thread_id: string;
				from_address: string;
				from_name: string | null;
				to: string;
				cc: string;
				subject: string;
				snippet: string;
				has_attachments: number;
				label_ids: string | null;
			}>(
				`SELECT m.thread_id, m.from_address, m.from_name, m."to", m.cc, m.subject, m.snippet, m.has_attachments,
					(SELECT group_concat(label_id) FROM message_labels WHERE message_id = m.id) AS label_ids
				 FROM messages m WHERE m.id = ?`,
				messageId,
			)
			.toArray()[0];
		if (!row) return;

		const mailboxId = this.ctx.id.name ?? "";
		const labels = row.label_ids ? row.label_ids.split(",").sort() : [];
		const folder = folderOf(labels);
		const data: WebhookEventData = {
			id: messageId,
			thread_id: row.thread_id,
			from: row.from_address,
			from_name: row.from_name ?? "",
			to: addressesOf(row.to),
			cc: addressesOf(row.cc),
			subject: row.subject,
			snippet: row.snippet,
			has_attachments: !!row.has_attachments,
			labels,
			folder,
			spam: folder === "spam",
			...(detail && Object.keys(detail).length ? { detail } : {}),
		};
		const event: WebhookEvent = {
			id: `evt_${mailboxId}_${key ?? crypto.randomUUID()}`,
			type,
			created_at: Date.now(),
			mailbox: mailboxId,
			data,
		};
		this.sql.exec(
			"INSERT OR IGNORE INTO outbox_events (event_id, type, payload, created_at) VALUES (?, ?, ?, ?)",
			event.id,
			event.type,
			JSON.stringify(event),
			event.created_at,
		);
	}

	private flushInFlight: Promise<WebhookFlushResult> | null = null;

	/** Hands new outbox rows to the directory without making the caller wait. */
	private flushWebhooksSoon(): void {
		this.ctx.waitUntil(this.flushWebhookEvents().catch((err) => console.warn("Webhook fan-out failed", String(err))));
	}

	/**
	 * Reads outbox rows after `webhook:cursor`, gives them to the directory, and
	 * advances the cursor only once it has accepted the batch. Safe to call
	 * concurrently: one run at a time shares its result.
	 */
	async flushWebhookEvents(): Promise<WebhookFlushResult> {
		if (!this.flushInFlight) {
			const run = this.doFlushWebhooks().finally(() => {
				if (this.flushInFlight === run) this.flushInFlight = null;
			});
			this.flushInFlight = run;
		}
		return this.flushInFlight;
	}

	private async doFlushWebhooks(): Promise<WebhookFlushResult> {
		const mailboxId = this.ctx.id.name ?? "";
		let sent = 0;
		for (;;) {
			const cursor = (await this.ctx.storage.get<number>(WEBHOOK_CURSOR_KEY)) ?? 0;
			const rows = this.sql
				.exec<{ id: number; payload: string }>(
					"SELECT id, payload FROM outbox_events WHERE id > ? ORDER BY id LIMIT ?",
					cursor,
					OUTBOX_BATCH,
				)
				.toArray();
			if (!rows.length) return { ok: true, sent };
			const events = rows.flatMap((row) => {
				try {
					return [JSON.parse(row.payload) as WebhookEvent];
				} catch {
					console.warn("Skipping an unreadable outbox row", row.id);
					return [];
				}
			});
			try {
				if (events.length) await webhookEnqueue.send(this.env, mailboxId, events);
			} catch (err) {
				// Leave the cursor where it is: the rows are handed over again next time.
				console.warn("Webhook enqueue failed", String(err));
				return { ok: false, sent };
			}
			const last = rows[rows.length - 1]!.id;
			await this.ctx.storage.put(WEBHOOK_CURSOR_KEY, last);
			sent += rows.length;
			if (rows.length < OUTBOX_BATCH) return { ok: true, sent };
		}
	}

	/**
	 * Outbox rows after `cursor`, oldest first, for the event stream. `cursor`
	 * is null only when there is nothing to read.
	 */
	async eventsSince(
		cursor: number,
		limit = OUTBOX_BATCH,
	): Promise<{ events: OutboxEventRow[]; cursor: number | null }> {
		const after = Number.isFinite(cursor) ? Math.max(0, Math.trunc(cursor)) : 0;
		const capped = Math.min(Math.max(Math.trunc(limit) || OUTBOX_BATCH, 1), OUTBOX_BATCH * 5);
		const rows = this.sql
			.exec<{ id: number; event_id: string; type: string; payload: string; created_at: number }>(
				"SELECT id, event_id, type, payload, created_at FROM outbox_events WHERE id > ? ORDER BY id LIMIT ?",
				after,
				capped,
			)
			.toArray();
		return {
			events: rows.map((row) => ({
				id: row.id,
				eventId: row.event_id,
				type: row.type,
				payload: row.payload,
				createdAt: row.created_at,
			})),
			cursor: rows.length ? rows[rows.length - 1]!.id : null,
		};
	}

	/** Deletes outbox rows older than the replay window. Called from the alarm. */
	private pruneOutbox(): void {
		this.sql.exec(
			"DELETE FROM outbox_events WHERE id IN (SELECT id FROM outbox_events WHERE created_at < ? LIMIT ?)",
			Date.now() - OUTBOX_RETENTION_MS,
			OUTBOX_PRUNE_BATCH,
		);
	}

	/** Deletes delivery events older than the analytics window. Called from the alarm. */
	private pruneDeliveryEvents(): void {
		const cutoff = Date.now() - DELIVERY_EVENT_RETENTION_MS;
		this.sql.exec(
			"DELETE FROM delivery_events WHERE id IN (SELECT id FROM delivery_events WHERE occurred_at < ? LIMIT ?)",
			cutoff,
			1000,
		);
	}

	private deliveryEvents(messageId: string): DeliveryEvent[] {
		return this.sql
			.exec<DeliveryEventRow>("SELECT * FROM delivery_events WHERE email_id = ? ORDER BY occurred_at, rowid", messageId)
			.toArray()
			.map((row) => ({
				id: row.id,
				messageId: row.email_id,
				type: row.type,
				source: row.source,
				recipient: row.recipient,
				url: row.url,
				errorCause: row.error_cause,
				errorDetail: row.error_detail,
				metadata: row.metadata ? (JSON.parse(row.metadata) as Record<string, unknown>) : null,
				occurredAt: row.occurred_at,
			}));
	}

	/** Open/click flags for every message in a conversation, in one query. */
	private deliveryEngagement(threadId: string): Map<string, { opened: boolean; clicked: boolean }> {
		const rows = this.sql
			.exec<{ email_id: string; type: "opened" | "clicked" }>(
				`SELECT DISTINCT email_id, type FROM delivery_events
				 WHERE type IN ('opened', 'clicked') AND email_id IN (SELECT id FROM messages WHERE thread_id = ?)`,
				threadId,
			)
			.toArray();
		const map = new Map<string, { opened: boolean; clicked: boolean }>();
		for (const row of rows) {
			const entry = map.get(row.email_id) ?? { opened: false, clicked: false };
			entry[row.type] = true;
			map.set(row.email_id, entry);
		}
		return map;
	}

	/** The delivery timeline for one message; null when the message isn't here. */
	async getDelivery(messageId: string): Promise<MessageDelivery | null> {
		const row = this.sql
			.exec<{ delivery_status: string | null }>("SELECT delivery_status FROM messages WHERE id = ?", messageId)
			.toArray()[0];
		if (!row) return null;
		const events = this.deliveryEvents(messageId);
		const summary = deliverySummary(events);
		return { status: (row.delivery_status as DeliveryStatus | null) ?? summary.status, opened: summary.opened, clicked: summary.clicked, events };
	}

	/**
	 * Records a click on a tracked link. The public route has already verified the
	 * token; this only ignores messages that aren't here or were never sent.
	 */
	/**
	 * Records that a member downloaded an attachment from a sent message. One
	 * row per message is enough for the engagement ledger; repeated downloads
	 * do not grow it.
	 */
	async recordAttachmentDownloaded(messageId: string): Promise<void> {
		const row = this.sql
			.exec<{ thread_id: string }>(
				`SELECT m.thread_id FROM messages m
				 WHERE m.id = ? AND EXISTS (SELECT 1 FROM message_labels WHERE message_id = m.id AND label_id = 'SENT')`,
				messageId,
			)
			.toArray()[0];
		if (!row) return;
		this.ctx.storage.transactionSync(() =>
			this.recordDeliveryEvent({
				messageId,
				type: "attachment_downloaded",
				source: "download",
				dedupeKey: `download:${messageId}`,
			}),
		);
		this.broadcast({ type: "threads.changed", threadIds: [row.thread_id] });
		this.flushWebhooksSoon();
	}

	async recordClick(messageId: string, url: string): Promise<void> {
		const row = this.sql
			.exec<{ thread_id: string }>(
				`SELECT thread_id FROM messages m
				 WHERE m.id = ? AND EXISTS (SELECT 1 FROM message_labels WHERE message_id = m.id AND label_id = 'SENT')`,
				messageId,
			)
			.toArray()[0];
		if (!row) return;
		const now = Date.now();
		const bucket = Math.floor(now / CLICK_DEBOUNCE_MS);
		// Keep the clicked flag bounded: a public link can be fetched without limit.
		const clicks = this.sql
			.exec<{ n: number }>("SELECT COUNT(*) AS n FROM delivery_events WHERE email_id = ? AND type = 'clicked'", messageId)
			.one().n;
		if (clicks >= MAX_CLICK_ROWS_PER_MESSAGE) return;
		this.ctx.storage.transactionSync(() =>
			// A repeat click on the same link in the same window is the same click.
			this.recordDeliveryEvent({
				messageId,
				type: "clicked",
				source: "redirect",
				url,
				occurredAt: now,
				dedupeKey: `click:${messageId}:${url}:${bucket}`,
			}),
		);
		this.broadcast({ type: "threads.changed", threadIds: [row.thread_id] });
		this.flushWebhooksSoon();
	}

	/**
	 * Files a delivery status report (a bounce): 5.x.x is permanent, 4.x.x is a
	 * delay. Best-effort: an unknown original Message-ID records nothing. The DSN
	 * itself is stored as ordinary mail by the caller.
	 */
	async recordDeliveryReport(input: {
		originalMessageId: string;
		reportMessageId: string | null;
		reports: { recipient: string | null; status: string; diagnostic: string | null; action: string | null }[];
	}): Promise<number> {
		const original = input.originalMessageId.replace(/^<|>$/g, "").trim();
		if (!original) return 0;
		// Bounce only mail this mailbox actually sent. A received message can carry
		// our address and a matching Message-ID, but a report about it is not a send
		// outcome and must not rewrite its delivery state or emit a bounce event.
		const row = this.sql
			.exec<{ id: string; thread_id: string; "to": string; cc: string; bcc: string }>(
				`SELECT m.id, m.thread_id, m."to", m.cc, m.bcc FROM messages m
				 WHERE m.message_id = ?1
				   AND EXISTS (SELECT 1 FROM message_labels ml WHERE ml.message_id = m.id AND ml.label_id = 'SENT')
				 LIMIT 1`,
				original,
			)
			.toArray()[0];
		if (!row) return 0;

		// A report is untrusted input. Only a recipient this mailbox actually
		// addressed may change the message's outcome. A report with no recipient
		// is accepted only when the original had exactly one, so it is unambiguous.
		const originalRecipients = new Set(
			[...JSON.parse(row.to), ...JSON.parse(row.cc), ...JSON.parse(row.bcc)]
				.map((a: { address?: string }) => normalizeAddress(a.address ?? ""))
				.filter(Boolean),
		);
		const reports = input.reports
			.filter((report) =>
				report.recipient ? originalRecipients.has(normalizeAddress(report.recipient)) : originalRecipients.size === 1,
			)
			.slice(0, MAX_DSN_RECIPIENTS);
		if (!reports.length) return 0;
		const recorded = this.ctx.storage.transactionSync(() => {
			let count = 0;
			for (const report of reports) {
				const family = /^([45])\./.exec(report.status)?.[1];
				if (!family) continue;
				this.recordDeliveryEvent({
					messageId: row.id,
					type: family === "5" ? "bounced" : "soft_bounced",
					source: "dsn",
					recipient: report.recipient,
					errorCause: report.status,
					errorDetail: report.diagnostic,
					metadata: report.action ? { action: report.action } : null,
					// A redelivered report names the same message and result; file it once.
					dedupeKey: input.reportMessageId
						? `dsn:${input.reportMessageId}:${original}:${report.recipient ?? ""}:${report.status}`
						: null,
					deferStatus: true,
				});
				count++;
			}
			if (count) this.refreshDeliveryStatus(row.id);
			return count;
		});
		if (recorded) this.broadcast({ type: "threads.changed", threadIds: [row.thread_id] });
		if (recorded) this.flushWebhooksSoon();
		return recorded;
	}

	/**
	 * Records one Cloudflare Email Service delivery event. The Queue consumer
	 * has already resolved the provider Message-ID to this mailbox and message.
	 * A redelivered event with the same provider id is a no-op.
	 */
	async recordProviderEvent(input: {
		messageId: string;
		type: DeliveryEventType;
		recipient: string | null;
		errorCause: string | null;
		errorDetail: string | null;
		metadata: Record<string, unknown> | null;
		occurredAt: number;
		dedupeKey: string;
	}): Promise<boolean> {
		const row = this.sql
			.exec<{ thread_id: string }>(
				`SELECT m.thread_id FROM messages m
				 WHERE m.id = ? AND EXISTS (SELECT 1 FROM message_labels WHERE message_id = m.id AND label_id = 'SENT')`,
				input.messageId,
			)
			.toArray()[0];
		if (!row) return false;
		const inserted = this.ctx.storage.transactionSync(() =>
			this.recordDeliveryEvent({
				messageId: input.messageId,
				type: input.type,
				source: "provider",
				recipient: input.recipient,
				errorCause: input.errorCause,
				errorDetail: input.errorDetail,
				metadata: input.metadata,
				occurredAt: input.occurredAt,
				dedupeKey: input.dedupeKey,
			}),
		);
		if (!inserted) return false;
		this.broadcast({ type: "threads.changed", threadIds: [row.thread_id] });
		this.flushWebhooksSoon();
		return true;
	}

	// ---- Open tracking ---------------------------------------------------------

	/**
	 * Records a pixel fetch for a tracked, sent message. The public route has
	 * already verified the token; this only has to ignore stale or untracked
	 * messages and debounce proxy bursts.
	 */
	async recordOpen(messageId: string): Promise<void> {
		const row = this.sql
			.exec<{ thread_id: string }>(
				`SELECT thread_id FROM messages m
				 WHERE m.id = ? AND m.tracking_origin IS NOT NULL
				   AND EXISTS (SELECT 1 FROM message_labels WHERE message_id = m.id AND label_id = 'SENT')`,
				messageId,
			)
			.toArray()[0];
		if (!row) return;

		const now = Date.now();
		const existing = this.sql
			.exec<{ last_opened_at: number }>("SELECT last_opened_at FROM message_opens WHERE message_id = ?", messageId)
			.toArray()[0];
		if (existing && existing.last_opened_at > now - OPEN_DEBOUNCE_MS) return;

		this.ctx.storage.transactionSync(() => {
			this.sql.exec(
				`INSERT INTO message_opens (message_id, first_opened_at, last_opened_at, open_count)
				 VALUES (?, ?, ?, 1)
				 ON CONFLICT(message_id) DO UPDATE SET
					last_opened_at = excluded.last_opened_at,
					open_count = message_opens.open_count + 1`,
				messageId,
				now,
				now,
			);
			// The counter stays for backwards compatibility; the ledger is the timeline.
			// An open never changes delivery_status (engagement is not a lifecycle event).
			this.recordDeliveryEvent({ messageId, type: "opened", source: "pixel", occurredAt: now });
		});
		this.broadcast({ type: "threads.changed", threadIds: [row.thread_id] });
		this.flushWebhooksSoon();
	}

	// ---- Snooze ----------------------------------------------------------------

	/** Takes conversations out of the inbox until `until`, when they come back unread. */
	async snoozeThreads(threadIds: string[], until: number): Promise<Result<{ threadIds: string[] }>> {
		if (threadIds.length > MAX_BATCH) return fail("invalid", `At most ${MAX_BATCH} threads at a time`);
		if (until <= Date.now()) return fail("invalid", "Pick a time in the future");
		const existing = this.sql
			.exec<{ id: string }>("SELECT id FROM threads WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify(threadIds))
			.toArray()
			.map((r) => r.id);
		if (!existing.length) return fail("not_found", "Conversation not found");

		const now = Date.now();
		this.ctx.storage.transactionSync(() => {
			for (const id of existing) {
				this.sql.exec("INSERT OR REPLACE INTO snoozes (thread_id, until, created_at) VALUES (?, ?, ?)", id, until, now);
				this.sql.exec(
					`DELETE FROM message_labels WHERE label_id = 'INBOX' AND message_id IN (SELECT id FROM messages WHERE thread_id = ?)`,
					id,
				);
				this.sql.exec(
					`INSERT OR IGNORE INTO message_labels (message_id, label_id, added_at)
					 SELECT id, 'SNOOZED', ? FROM messages WHERE thread_id = ?`,
					now,
					id,
				);
				this.refreshThreadLabels(id);
			}
		});
		await this.scheduleAlarm();
		this.broadcast({ type: "threads.changed", threadIds: existing });
		return ok({ threadIds: existing });
	}

	/** Ends a snooze now: the conversation goes back to the inbox. */
	async unsnoozeThreads(threadIds: string[]): Promise<Result<{ threadIds: string[] }>> {
		if (threadIds.length > MAX_BATCH) return fail("invalid", `At most ${MAX_BATCH} threads at a time`);
		const woken = this.ctx.storage.transactionSync(() => {
			const ids = this.cancelSnoozes(threadIds);
			for (const id of ids) this.returnToInbox(id, false);
			return ids;
		});
		await this.scheduleAlarm();
		if (woken.length) this.broadcast({ type: "threads.changed", threadIds: woken });
		return ok({ threadIds: woken });
	}

	/** Drops snoozes for these threads (if any) and returns which ones were snoozed. Call inside a transaction. */
	private cancelSnoozes(threadIds: string[]): string[] {
		const ids = this.sql
			.exec<{ thread_id: string }>("SELECT thread_id FROM snoozes WHERE thread_id IN (SELECT value FROM json_each(?))", JSON.stringify(threadIds))
			.toArray()
			.map((r) => r.thread_id);
		for (const id of ids) {
			this.sql.exec("DELETE FROM snoozes WHERE thread_id = ?", id);
			this.sql.exec(
				`DELETE FROM message_labels WHERE label_id = 'SNOOZED' AND message_id IN (SELECT id FROM messages WHERE thread_id = ?)`,
				id,
			);
			this.refreshThreadLabels(id);
		}
		return ids;
	}

	/** Puts a conversation back in the inbox, optionally unread and at the top. Call inside a transaction. */
	private returnToInbox(threadId: string, asNew: boolean): void {
		const now = Date.now();
		this.sql.exec(
			`INSERT OR IGNORE INTO message_labels (message_id, label_id, added_at)
			 SELECT id, 'INBOX', ? FROM messages m WHERE thread_id = ?
			   AND NOT EXISTS (SELECT 1 FROM message_labels x WHERE x.message_id = m.id AND x.label_id IN ('DRAFT', 'OUTBOX'))`,
			now,
			threadId,
		);
		if (asNew) {
			this.sql.exec(
				`INSERT OR IGNORE INTO message_labels (message_id, label_id, added_at)
				 SELECT id, 'UNREAD', ? FROM messages m WHERE thread_id = ?
				   AND NOT EXISTS (SELECT 1 FROM message_labels x WHERE x.message_id = m.id AND x.label_id IN ('DRAFT', 'OUTBOX'))
				 ORDER BY received_at DESC LIMIT 1`,
				now,
				threadId,
			);
			// Back at the top of the inbox, dated when it returned.
			this.sql.exec("UPDATE threads SET last_message_at = MAX(last_message_at, ?) WHERE id = ?", now, threadId);
		}
		this.refreshThreadLabels(threadId);
	}

	private wakeSnoozes(): string[] {
		const woken = this.ctx.storage.transactionSync(() => {
			const due = this.sql
				.exec<{ thread_id: string }>("SELECT thread_id FROM snoozes WHERE until <= ? LIMIT ?", Date.now(), MAX_BATCH)
				.toArray()
				.map((r) => r.thread_id);
			const ids = this.cancelSnoozes(due);
			for (const id of ids) this.returnToInbox(id, true);
			return ids;
		});
		if (woken.length) this.broadcast({ type: "threads.changed", threadIds: woken });
		return woken;
	}

	private async notifySnoozeWake(threadIds: string[]): Promise<void> {
		const mailboxId = this.ctx.id.name;
		if (!mailboxId) return;
		const own = await this.ownAddresses();
		if (!own) return;
		const threads = this.sql
			.exec<{ id: string; subject: string }>(
				"SELECT id, subject FROM threads WHERE id IN (SELECT value FROM json_each(?))",
				JSON.stringify(threadIds),
			)
			.toArray();
		await notifySnoozed(this.env, { id: mailboxId, address: own.address }, threads);
	}

	// ---- Emptying Trash and Spam ----------------------------------------------------

	/** Deletes messages that have been in Trash or Spam for 30 days, with their files. */
	private async purgeExpired(): Promise<void> {
		const ids = this.sql
			.exec<{ message_id: string }>(
				`SELECT DISTINCT message_id FROM message_labels
				 WHERE label_id IN ('TRASH', 'SPAM') AND coalesce(added_at, 0) <= ? LIMIT ?`,
				Date.now() - RETENTION_MS,
				PURGE_BATCH,
			)
			.toArray()
			.map((r) => r.message_id);
		if (!ids.length) return;
		const { ids: threadIds, keys } = this.ctx.storage.transactionSync(() => this.deleteMessages(ids.filter((id) => !this.inFlight.has(id))));
		for (let i = 0; i < keys.length; i += 1000) await this.env.BUCKET.delete(keys.slice(i, i + 1000));
		this.broadcast({ type: "threads.changed", threadIds });
	}

	/** Whether the setting for moving suspicious mail to Spam is on (default true). */
	private spamFilterEnabled(): boolean {
		const row = this.sql.exec<{ value: string }>("SELECT value FROM settings WHERE key = 'spamFilter'").toArray()[0];
		return row ? JSON.parse(row.value) !== false : true;
	}

	/** Whether first-contact mail waits in the Screener (default false). */
	private screenerEnabled(): boolean {
		const row = this.sql.exec<{ value: string }>("SELECT value FROM settings WHERE key = 'screener'").toArray()[0];
		return row ? JSON.parse(row.value) === true : false;
	}

	private isBlocked(address: string): boolean {
		const value = address.toLowerCase();
		const domain = value.split("@")[1] ?? "";
		return (
			this.sql
				.exec(
					"SELECT 1 FROM blocked_senders WHERE (kind = 'address' AND value = ?) OR (kind = 'domain' AND value = ?) LIMIT 1",
					value,
					domain,
				)
				.toArray().length > 0
		);
	}

	/** What's wrong with a message's sender, and whether it should be filed as Spam. Call inside a transaction. */
	private spamSignalsFor(input: IngestInput): { signals: SpamSignals | null; fileAsSpam: boolean } {
		const blocked = this.isBlocked(input.from.address);
		const auth = authenticationProblems(input.authResults);
		if (!blocked && !auth.suspicious) return { signals: null, fileAsSpam: false };
		const reasons = blocked ? ["You blocked this sender", ...auth.reasons] : auth.reasons;
		return {
			signals: { blocked, authentication: auth.suspicious, reasons },
			fileAsSpam: blocked || (auth.suspicious && this.spamFilterEnabled()),
		};
	}

	/**
	 * Whether a first-contact message should wait in the Screener. "Known" means any
	 * of: the mailbox's own address or an alias, a saved contact, somebody this
	 * mailbox has written to, a sender already allowed, a conversation already in
	 * the mailbox outside the Screener, or a local mailbox.
	 * Call inside the ingest transaction, after the message row exists.
	 */
	private shouldScreen(input: IngestInput, own: { address: string; aliases: string[] } | null, senderIsLocal: boolean, enabled: boolean): boolean {
		// Machine-mail headers are written by the sender, so they cannot select the
		// exemption. `automated` still decides the RFC 3834 vacation reply.
		if (input.imported || !enabled) return false;
		const sender = normalizeAddress(input.from.address);
		if (!sender) return true;
		// A delivery report from a stranger still needs no decision from the owner.
		if (input.deliveryReport) return false;
		// The sender writes the From header. The mailbox's own addresses, aliases
		// and local mailboxes are an exemption only when the edge authenticated it.
		const authenticated = input.authResults?.dmarc === "pass";
		if (authenticated && own && (sender === normalizeAddress(own.address) || own.aliases.some((alias) => normalizeAddress(alias) === sender))) {
			return false;
		}
		if (authenticated && senderIsLocal) return false;
		// A saved contact, or anyone this mailbox has written to.
		if (this.sql.exec("SELECT 1 FROM address_book_emails WHERE address = ? LIMIT 1", sender).toArray().length > 0) return false;
		const contact = this.sql.exec<{ sent_count: number }>("SELECT sent_count FROM contacts WHERE address = ?", sender).toArray()[0];
		if (contact && contact.sent_count > 0) return false;
		// An explicit verdict from a previous visit: allowed senders pass, blocked ones
		// are handled by blocked_senders (the Screener itself does not re-screen them).
		if (this.sql.exec("SELECT 1 FROM screener_senders WHERE address = ? LIMIT 1", sender).toArray().length > 0) return false;
		// A conversation already in the mailbox passes; one whose only mail is screened does not.
		const knownThread = this.sql
			.exec(
				`SELECT 1 FROM messages m
				 WHERE m.from_address = ? AND m.id != ?
				   AND NOT EXISTS (SELECT 1 FROM message_labels ml WHERE ml.message_id = m.id AND ml.label_id = 'SCREENER')
				 LIMIT 1`,
				sender,
				input.id,
			)
			.toArray();
		return knownThread.length === 0;
	}

	// ---- Blocked senders ------------------------------------------------------

	async listBlockedSenders(): Promise<BlockedSender[]> {
		return this.sql
			.exec<{ id: string; kind: BlockedSender["kind"]; value: string; created_at: number }>(
				"SELECT * FROM blocked_senders ORDER BY created_at",
			)
			.toArray()
			.map((r) => ({ id: r.id, kind: r.kind, value: r.value, createdAt: r.created_at }));
	}

	/** Blocks one address (`person@example.com`) or a whole domain (`example.com` or `@example.com`). */
	async blockSender(raw: string): Promise<Result<BlockedSender>> {
		const value = raw.trim().toLowerCase().replace(/^@/, "");
		const kind: BlockedSender["kind"] = value.includes("@") ? "address" : "domain";
		if (kind === "address" ? !isValidAddress(value) : !isValidDomain(value)) {
			return fail("invalid", kind === "address" ? "Enter a valid email address or domain" : "Enter a valid domain");
		}
		const existing = this.sql
			.exec<{ id: string; kind: BlockedSender["kind"]; value: string; created_at: number }>(
				"SELECT * FROM blocked_senders WHERE value = ?",
				value,
			)
			.toArray()[0];
		if (existing) return ok({ id: existing.id, kind: existing.kind, value: existing.value, createdAt: existing.created_at });
		if (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM blocked_senders").one().n >= 1000) {
			return fail("invalid", "At most 1000 blocked senders");
		}
		const row = { id: crypto.randomUUID(), kind, value, created_at: Date.now() };
		this.sql.exec(
			"INSERT INTO blocked_senders (id, kind, value, created_at) VALUES (?, ?, ?, ?)",
			row.id,
			row.kind,
			row.value,
			row.created_at,
		);
		return ok({ id: row.id, kind: row.kind, value: row.value, createdAt: row.created_at });
	}

	async unblockSender(id: string): Promise<Result<null>> {
		return this.sql.exec("DELETE FROM blocked_senders WHERE id = ?", id).rowsWritten
			? ok(null)
			: fail("not_found", "Blocked sender not found");
	}

	// ---- Contacts ----------------------------------------------------------------

	/** Remembers people this mailbox writes to or hears from. Call inside a transaction. */
	private recordContacts(people: EmailAddress[], direction: "sent" | "received", at: number): void {
		const column = direction === "sent" ? "sent_count" : "received_count";
		for (const p of people) {
			if (!p.address) continue;
			this.sql.exec(
				`INSERT INTO contacts (address, name, ${column}, last_contacted) VALUES (?, ?, 1, ?)
				 ON CONFLICT (address) DO UPDATE SET
					${column} = ${column} + 1,
					last_contacted = MAX(last_contacted, excluded.last_contacted),
					name = CASE WHEN excluded.name != '' THEN excluded.name ELSE contacts.name END`,
				p.address,
				p.name ?? "",
				at,
			);
		}
	}

	/** Recipient suggestions: saved contacts first, then people you write to most. */
	async listContacts(query: string, limit: number, exclude: string[] = []): Promise<Contact[]> {
		return addressBook.suggest(this.sql, query, limit, exclude);
	}

	// ---- Address book --------------------------------------------------------------

	async listSavedContacts(query = ""): Promise<SavedContact[]> {
		return addressBook.listSaved(this.sql, query);
	}

	async listOtherContacts(query: string, limit: number, exclude: string[]): Promise<OtherContact[]> {
		return addressBook.listOther(this.sql, query, limit, exclude);
	}

	async createSavedContact(input: SavedContactInput): Promise<Result<SavedContact>> {
		return this.ctx.storage.transactionSync(() => addressBook.createSaved(this.sql, input));
	}

	async updateSavedContact(id: string, input: SavedContactInput): Promise<Result<SavedContact>> {
		return this.ctx.storage.transactionSync(() => addressBook.updateSaved(this.sql, id, input));
	}

	async deleteSavedContacts(ids: string[]): Promise<Result<{ deleted: number }>> {
		const deleted = this.ctx.storage.transactionSync(() => addressBook.deleteSaved(this.sql, ids));
		return deleted ? ok({ deleted }) : fail("not_found", "Contact not found");
	}

	async importContacts(cards: VCardContact[]): Promise<ImportContactsResult> {
		return this.ctx.storage.transactionSync(() => {
			const result = addressBook.importCards(this.sql, cards);
			result.groupsAdded = contactGroups.importCategories(this.sql, cards);
			return result;
		});
	}

	// ---- Contact groups ------------------------------------------------------------

	async listContactGroups(query = "", limit = 200): Promise<ContactGroupSummary[]> {
		return contactGroups.listGroups(this.sql, query, limit);
	}

	async getContactGroup(id: string): Promise<ContactGroup | null> {
		return contactGroups.getGroup(this.sql, id);
	}

	async createContactGroup(input: ContactGroupInput): Promise<Result<ContactGroup>> {
		return this.ctx.storage.transactionSync(() => contactGroups.createGroup(this.sql, input));
	}

	async updateContactGroup(id: string, input: ContactGroupInput): Promise<Result<ContactGroup>> {
		return this.ctx.storage.transactionSync(() => contactGroups.updateGroup(this.sql, id, input));
	}

	async deleteContactGroup(id: string): Promise<Result<{ deleted: number }>> {
		const deleted = this.ctx.storage.transactionSync(() => contactGroups.deleteGroup(this.sql, id));
		return deleted ? ok({ deleted: 1 }) : fail("not_found", "Group not found");
	}

	/** Group names per address, for the vCard export. */
	async contactGroupNames(): Promise<Record<string, string[]>> {
		return Object.fromEntries(contactGroups.groupNamesForAddresses(this.sql));
	}

	/** Adds groups from a backup manifest, merging by name. Call inside a transaction. */
	restoreContactGroups(groups: ContactGroupInput[]): void {
		for (const group of groups) {
			const existing = this.sql
				.exec<{ id: string }>("SELECT id FROM contact_groups WHERE lower(name) = lower(?)", group.name)
				.toArray()[0];
			if (!existing) {
				contactGroups.createGroup(this.sql, group);
				continue;
			}
			const current = contactGroups.getGroup(this.sql, existing.id);
			if (!current) continue;
			const known = new Set(current.members.map((m) => normalizeAddress(m.address)));
			const members = [...current.members, ...group.members.filter((m) => !known.has(normalizeAddress(m.address)))];
			contactGroups.updateGroup(this.sql, existing.id, { name: current.name, members });
		}
	}

	// ---- Filters ---------------------------------------------------------------------

	async listFilters(): Promise<MailFilter[]> {
		return this.sql
			.exec<{ id: string; query: string; actions: string; enabled: number; position: number; created_at: number }>(
				"SELECT * FROM filters ORDER BY position, created_at, rowid",
			)
			.toArray()
			.map((f) => ({
				id: f.id,
				query: f.query,
				actions: normalizeFilterActions(JSON.parse(f.actions)),
				enabled: f.enabled !== 0,
				position: f.position,
				createdAt: f.created_at,
			}));
	}

	/** Counts what a rule would touch today, without changing anything. */
	async previewFilter(query: string): Promise<Result<FilterPreview>> {
		if (!parseSearch(query).length) return fail("invalid", "A filter needs search criteria");
		const compiled = this.compileFilter(query);
		if (!compiled) return fail("invalid", "A filter needs search criteria");
		const rows = this.sql
			.exec<{ thread_id: string; subject: string }>(
				`SELECT DISTINCT m.thread_id, t.subject FROM messages m JOIN threads t ON t.id = m.thread_id
				 WHERE (${compiled.where})
				   AND NOT EXISTS (SELECT 1 FROM message_labels x WHERE x.message_id = m.id AND x.label_id IN ('TRASH', 'SPAM', 'DRAFT', 'OUTBOX'))
				 LIMIT ${MAX_BATCH + 1}`,
				...compiled.params,
			)
			.toArray();
		const subjects = [...new Map(rows.map((row) => [row.thread_id, row.subject])).values()];
		return ok({
			conversations: Math.min(subjects.length, MAX_BATCH),
			truncated: subjects.length > MAX_BATCH,
			subjects: subjects.slice(0, 3),
		});
	}

	/** Query and actions are checked together, so an edit is never saved half-valid. */
	private checkFilter(query: string, actions: FilterActions): Result<{ query: string; actions: FilterActions }> {
		if (!parseSearch(query).length) return fail("invalid", "A filter needs search criteria");
		const normalized: FilterActions = normalizeFilterActions(actions);
		if (!Object.values(normalized).some((value) => value === true || (typeof value === "string" && value.length > 0))) {
			return fail("invalid", "Choose at least one action");
		}
		if (normalized.labelId) {
			const label = this.sql.exec<{ type: string }>("SELECT type FROM labels WHERE id = ?", normalized.labelId).toArray()[0];
			if (label?.type !== "user") return fail("invalid", "Unknown label");
		}
		return ok({ query: query.trim(), actions: normalized });
	}

	async createFilter(
		query: string,
		actions: FilterActions,
		applyToExisting: boolean,
		createdBy: string | null = null,
	): Promise<Result<{ filter: MailFilter; applied: number }>> {
		const checked = this.checkFilter(query, actions);
		if (!checked.ok) return checked;
		const normalized = checked.value.actions;
		if (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM filters").one().n >= MAX_FILTERS) {
			return fail("invalid", `At most ${MAX_FILTERS} filters`);
		}
		const next = this.sql.exec<{ n: number }>("SELECT coalesce(MAX(position), -1) + 1 AS n FROM filters").one().n;
		const filter: MailFilter = {
			id: crypto.randomUUID(),
			query: checked.value.query,
			actions: normalized,
			enabled: true,
			position: next,
			createdAt: Date.now(),
		};
		this.sql.exec(
			"INSERT INTO filters (id, query, actions, enabled, position, created_at, created_by) VALUES (?, ?, ?, 1, ?, ?, ?)",
			filter.id,
			filter.query,
			JSON.stringify(normalized),
			filter.position,
			filter.createdAt,
			createdBy ? normalizeAddress(createdBy) : null,
		);

		let applied = 0;
		if (applyToExisting) {
			const compiled = this.compileFilter(filter.query);
			if (compiled) {
				const threadIds = this.sql
					.exec<{ thread_id: string }>(
						`SELECT DISTINCT m.thread_id FROM messages m WHERE (${compiled.where})
						   AND NOT EXISTS (SELECT 1 FROM message_labels x WHERE x.message_id = m.id AND x.label_id IN ('TRASH', 'SPAM', 'DRAFT', 'OUTBOX'))
						 LIMIT ${MAX_BATCH}`,
						...compiled.params,
					)
					.toArray()
					.map((r) => r.thread_id);
				const { add, remove } = filterDelta(normalized);
				if (threadIds.length) {
					const result = await this.modifyThreads(threadIds, add, remove);
					const changed = new Set(result.ok ? result.value.threadIds : []);
					if (normalized.assignTo) {
						const unowned = this.sql
							.exec<{ id: string }>(
								`SELECT id FROM threads
								 WHERE id IN (SELECT value FROM json_each(?)) AND assigned_to IS NULL`,
								JSON.stringify(threadIds),
							)
							.toArray()
							.map((row) => row.id);
						if (unowned.length) {
							this.sql.exec(
								`UPDATE threads SET assigned_to = ?, assigned_at = ?, assigned_by = NULL
								 WHERE id IN (SELECT value FROM json_each(?)) AND assigned_to IS NULL`,
								normalized.assignTo,
								Date.now(),
								JSON.stringify(unowned),
							);
							for (const id of unowned) changed.add(id);
							this.broadcast({ type: "threads.changed", threadIds: unowned });
						}
					}
					applied = changed.size;
				}
			}
		}
		return ok({ filter, applied });
	}

	async updateFilter(
		id: string,
		patch: { query?: string; actions?: FilterActions; enabled?: boolean },
		updatedBy: string | null = null,
	): Promise<Result<MailFilter>> {
		const row = this.sql
			.exec<{ query: string; actions: string; enabled: number; position: number; created_at: number }>(
				"SELECT query, actions, enabled, position, created_at FROM filters WHERE id = ?",
				id,
			)
			.toArray()[0];
		if (!row) return fail("not_found", "Filter not found");
		const checked = this.checkFilter(patch.query ?? row.query, patch.actions ?? normalizeFilterActions(JSON.parse(row.actions)));
		if (!checked.ok) return checked;
		const enabled = patch.enabled === undefined ? row.enabled !== 0 : patch.enabled;
		// Whoever last directs a rule's actions is the author delivery re-checks,
		// so a member can't leave egress behind under someone else's name.
		const author = patch.actions !== undefined && updatedBy ? normalizeAddress(updatedBy) : null;
		this.sql.exec(
			"UPDATE filters SET query = ?, actions = ?, enabled = ?, created_by = coalesce(?, created_by) WHERE id = ?",
			checked.value.query,
			JSON.stringify(checked.value.actions),
			enabled ? 1 : 0,
			author,
			id,
		);
		return ok({
			id,
			query: checked.value.query,
			actions: checked.value.actions,
			enabled,
			position: row.position,
			createdAt: row.created_at,
		});
	}

	/** Moves filters into the caller's order; every current filter must be named once. */
	async reorderFilters(ids: string[]): Promise<Result<MailFilter[]>> {
		const current = this.sql.exec<{ id: string }>("SELECT id FROM filters ORDER BY position, created_at, rowid").toArray().map((r) => r.id);
		if (ids.length !== current.length || new Set(ids).size !== ids.length || ids.some((id) => !current.includes(id))) {
			return fail("invalid", "The filter list changed; reload it and try again");
		}
		this.ctx.storage.transactionSync(() => {
			ids.forEach((id, position) => this.sql.exec("UPDATE filters SET position = ? WHERE id = ?", position, id));
		});
		return ok(await this.listFilters());
	}

	async deleteFilter(id: string): Promise<Result<null>> {
		return this.sql.exec("DELETE FROM filters WHERE id = ?", id).rowsWritten ? ok(null) : fail("not_found", "Filter not found");
	}

	private compileFilter(query: string): { where: string; params: (string | number)[] } | null {
		const labels = this.sql.exec<{ id: string; name: string }>("SELECT id, name FROM labels WHERE type = 'user'").toArray();
		const compiled = compileSearch(parseSearch(query), { labels, now: Date.now(), tzOffsetMinutes: 0, viewer: "" });
		return compiled.where ? { where: compiled.where, params: compiled.params } : null;
	}

	/** Whether one filter's query matches this message. Never throws a bad query into ingest. */
	private filterMatches(query: string, messageId: string): boolean {
		const compiled = this.compileFilter(query);
		if (!compiled) return false;
		try {
			return (
				this.sql
					.exec(`SELECT 1 FROM messages m WHERE m.id = ?${compiled.params.length + 1} AND (${compiled.where})`, ...compiled.params, messageId)
					.toArray().length > 0
			);
		} catch (err) {
			console.warn("Filter failed", { query, err: String(err) });
			return false;
		}
	}

	/**
	 * Lifts authentication-based Spam for a message that a never-spam rule
	 * matches. Called before the Screener and the other filter actions, and
	 * never for a blocked sender. Returns true when it moved the message.
	 */
	private applyNeverSpam(messageId: string): boolean {
		const filters = this.sql
			.exec<{ query: string; actions: string }>("SELECT query, actions FROM filters WHERE enabled = 1 ORDER BY position, created_at, rowid")
			.toArray();
		let rescued = false;
		for (const filter of filters) {
			const actions = JSON.parse(filter.actions) as FilterActions;
			if (!actions.neverSpam || !this.filterMatches(filter.query, messageId)) continue;
			this.sql.exec("DELETE FROM message_labels WHERE message_id = ? AND label_id = 'SPAM'", messageId);
			this.sql.exec(
				"INSERT OR IGNORE INTO message_labels (message_id, label_id, added_at) SELECT ?, id, ? FROM labels WHERE id = 'INBOX'",
				messageId,
				Date.now(),
			);
			rescued = true;
		}
		return rescued;
	}

	/**
	 * Runs every filter against a newly received message and applies the matching
	 * ones. Returns the addresses that asked for a forwarded copy; forwarding
	 * happens after the transaction, because it uses the network. Call inside a
	 * transaction.
	 */
	private applyFilters(messageId: string): {
		forwards: { to: string; author: string | null }[];
		assigned: { threadId: string; to: string; subject: string } | null;
	} {
		const filters = this.sql
			.exec<{ query: string; actions: string; created_by: string | null }>(
				"SELECT query, actions, created_by FROM filters WHERE enabled = 1 ORDER BY position, created_at, rowid",
			)
			.toArray();
		const thread = this.sql
			.exec<{ id: string; subject: string }>(
				"SELECT t.id, t.subject FROM threads t JOIN messages m ON m.thread_id = t.id WHERE m.id = ?",
				messageId,
			)
			.toArray()[0];
		const now = Date.now();
		const forwards: { to: string; author: string | null }[] = [];
		let assigned: { threadId: string; to: string; subject: string } | null = null;
		for (const f of filters) {
			if (!this.filterMatches(f.query, messageId)) continue;
			const actions = JSON.parse(f.actions) as FilterActions;
			const { add, remove } = filterDelta(actions);
			for (const l of add) {
				this.sql.exec(
					"INSERT OR IGNORE INTO message_labels (message_id, label_id, added_at) SELECT ?, id, ? FROM labels WHERE id = ?",
					messageId,
					now,
					l,
				);
			}
			for (const l of remove) this.sql.exec("DELETE FROM message_labels WHERE message_id = ? AND label_id = ?", messageId, l);
			if (actions.forwardTo) {
				const to = normalizeAddress(actions.forwardTo);
				if (to && !forwards.some((target) => target.to === to)) {
					forwards.push({ to, author: f.created_by ? normalizeAddress(f.created_by) : null });
				}
			}
			// Routing only fills a conversation nobody owns yet, and the first matching
			// rule wins; a reply must not steal work from the person already on it.
			if (actions.assignTo && thread && !assigned) {
				const changed = this.sql.exec(
					"UPDATE threads SET assigned_to = ?, assigned_at = ? WHERE id = ? AND assigned_to IS NULL",
					normalizeAddress(actions.assignTo),
					now,
					thread.id,
				).rowsWritten;
				if (changed) assigned = { threadId: thread.id, to: normalizeAddress(actions.assignTo), subject: thread.subject ?? "" };
			}
		}
		return { forwards, assigned };
	}

	/**
	 * Re-checks a forwarding rule's author at delivery time, mirroring the
	 * queued-send check: a rule saved by somebody who has since lost access
	 * stops forwarding even if its removal handler did not run.
	 */
	private async authorizedForwardTargets(targets: { to: string; author: string | null }[]): Promise<string[]> {
		const mailboxId = this.ctx.id.name;
		if (!mailboxId || !targets.length) return [];
		const registry = getRegistry(this.env);
		const allowed: string[] = [];
		for (const target of targets) {
			// No author means no role to re-check, so the rule does not forward.
			if (!target.author) continue;
			const role = await registry.roleFor(mailboxId, target.author, await this.isAdminAddress(target.author));
			if (!role || role === "viewer") continue;
			allowed.push(target.to);
		}
		return allowed;
	}

	/**
	 * Sends a copy of a message to the addresses a filter named. Best-effort:
	 * the message is already stored, so a failed forward is logged, never a
	 * delivery failure. Local addresses are skipped to make a forwarding loop
	 * impossible, and at most five copies go out per message.
	 */
	private async forwardCopies(messageId: string, targets: string[]): Promise<void> {
		const mailboxId = this.ctx.id.name;
		if (!mailboxId) return;
		const own = await getRegistry(this.env).getMailbox(mailboxId);
		if (!own) return;
		const row = this.sql
			.exec<{
				subject: string;
				from_address: string;
				from_name: string | null;
				to: string;
				cc: string;
				sent_at: number;
				text_body: string | null;
				html_body: string | null;
				html_key: string | null;
			}>(
				`SELECT subject, from_address, from_name, "to", cc, sent_at, text_body, html_body, html_key
				 FROM messages WHERE id = ?`,
				messageId,
			)
			.toArray()[0];
		if (!row) return;
		const attachments = this.sql
			.exec<{ filename: string; mime_type: string; disposition: string; content_id: string | null; r2_key: string }>(
				"SELECT filename, mime_type, disposition, content_id, r2_key FROM attachments WHERE message_id = ? ORDER BY rowid",
				messageId,
			)
			.toArray();
		const html = row.html_body ?? (row.html_key ? ((await this.env.BUCKET.get(row.html_key))?.text() ?? null) : null);
		const text = row.text_body ?? "";
		const addressed = [...addressesOf(row.to), ...addressesOf(row.cc)].join(", ");
		const headerText = [
			"---------- Forwarded message ----------",
			`From: ${row.from_name ? `${row.from_name} <${row.from_address}>` : row.from_address}`,
			`Date: ${new Date(row.sent_at).toUTCString()}`,
			`Subject: ${row.subject}`,
			`To: ${addressed}`,
			"",
		].join("\n");
		const escape = (value: string) => value.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
		const forwardedHtml =
			`<div class="gmail_quote"><p>${escape(headerText).replace(/\n/g, "<br>")}</p></div>` +
			(html ?? `<pre>${escape(text)}</pre>`);
		const forwardedText = `${headerText}\n${text}`.slice(0, TEXT_LIMIT);

		for (const target of [...new Set(targets)].slice(0, 5)) {
			const address = normalizeAddress(target);
			if (!isValidAddress(address)) continue;
			// A copy to another local mailbox could match its own forward rule and loop.
			if (await getRegistry(this.env).resolveRecipient(address)) {
				console.warn("Filter forward skipped a local address", address);
				continue;
			}
			try {
				await transport.send(
					this.env,
					await buildEmail(this.env, {
						from: { name: own.displayName, address: own.address },
						to: [{ name: "", address }],
						cc: [],
						bcc: [],
						subject: cleanSubject(`Fwd: ${row.subject}`),
						html: forwardedHtml,
						text: forwardedText,
						inReplyTo: null,
						references: [],
						attachments: attachments.map((a) => ({
							filename: a.filename,
							mimeType: a.mime_type,
							disposition: a.disposition === "inline" ? "inline" : "attachment",
							contentId: a.content_id,
							r2Key: a.r2_key,
						})),
					}),
				);
			} catch (err) {
				console.warn("Filter forward failed", { target: address, err: String(err) });
			}
		}
	}

	// ---- Vacation responder ------------------------------------------------------------

	/**
	 * Sends the vacation reply for a message that just arrived, if the
	 * responder is on and this sender hasn't had one recently. Never throws:
	 * a failed auto-reply must not fail delivery.
	 */
	async autoReply(input: {
		messageId: string;
		mailbox: EmailAddress;
		from: EmailAddress;
		/** The verdicts the receiving edge recorded for the header From domain. */
		authResults: AuthResults | null;
		subject: string;
		inReplyTo: string | null;
		references: string[];
		automated: boolean;
	}): Promise<"sent" | "skipped"> {
		try {
			const { vacation } = await this.getSettings();
			const now = Date.now();
			// Anyone can write the header From, so answer only an address the edge
			// authenticated with DMARC, and answer that address rather than the envelope.
			const sender = normalizeAddress(input.from.address);
			if (!vacation.enabled || !vacation.message.trim() || input.automated || !sender) return "skipped";
			if (input.authResults?.dmarc !== "pass") return "skipped";
			if ((vacation.startAt !== null && now < vacation.startAt) || (vacation.endAt !== null && now > vacation.endAt)) return "skipped";
			if (sender === normalizeAddress(input.mailbox.address)) return "skipped";
			const labels = this.sql
				.exec<{ label_id: string }>("SELECT label_id FROM message_labels WHERE message_id = ?", input.messageId)
				.toArray()
				.map((r) => r.label_id);
			if (labels.includes(SystemLabel.SPAM) || labels.includes(SystemLabel.TRASH) || labels.includes(SystemLabel.MUTED)) return "skipped";
			if (vacation.contactsOnly) {
				const known = this.sql.exec<{ n: number }>("SELECT sent_count AS n FROM contacts WHERE address = ?", sender).toArray()[0];
				if (!known?.n && !addressBook.isSaved(this.sql, sender)) return "skipped";
			}
			const last = this.sql.exec<{ sent_at: number }>("SELECT sent_at FROM vacation_replies WHERE address = ?", sender).toArray()[0];
			if (last && now - last.sent_at < VACATION_INTERVAL_MS) return "skipped";
			// A hard cap per mailbox stops a stream of rotating senders from turning
			// the responder into a reflector even when contactsOnly is off.
			const recent = this.sql
				.exec<{ n: number }>("SELECT COUNT(*) AS n FROM vacation_replies WHERE sent_at > ?", now - 60 * 60 * 1000)
				.one().n;
			if (recent >= MAX_VACATION_REPLIES_PER_HOUR) return "skipped";

			const stored = this.sql.exec<{ message_id: string | null }>("SELECT message_id FROM messages WHERE id = ?", input.messageId).toArray()[0];
			const original = stored?.message_id ?? null;
			const references = [...input.references, ...(original ? [original] : [])].slice(-MAX_REFERENCES);
			const headers: Record<string, string> = { "Auto-Submitted": "auto-replied" };
			if (original) headers["In-Reply-To"] = `<${original}>`;
			const refs = referencesHeader(references);
			if (refs) headers.References = refs;
			// Record first: if sending throws halfway we'd rather miss a reply than send two.
			this.sql.exec("INSERT OR REPLACE INTO vacation_replies (address, sent_at) VALUES (?, ?)", sender, now);
			await transport.send(this.env, {
				from: input.mailbox.name ? { name: input.mailbox.name, email: input.mailbox.address } : input.mailbox.address,
				to: sender,
				subject: cleanSubject(vacation.subject.trim() || `Re: ${input.subject}`.trim()),
				text: vacation.message,
				html: vacation.message
					.split(/\n{2,}/)
					.map((p) => `<p>${p.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`).replace(/\n/g, "<br>")}</p>`)
					.join(""),
				headers,
			} as EmailMessageBuilder);
			return "sent";
		} catch (err) {
			console.warn("Vacation reply failed", String(err));
			return "skipped";
		}
	}

	// ---- Live updates ------------------------------------------------------

	/**
	 * Only WebSocket upgrades come through fetch(). The Worker has already
	 * checked access and names the user and mailbox in trusted headers
	 * (it overwrites any the client sent). Each socket is tagged with its
	 * user so it can be closed when that user loses access.
	 */
	async fetch(request: Request): Promise<Response> {
		if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
			return new Response("Expected a WebSocket upgrade", { status: 426 });
		}
		const user = request.headers.get(SOCKET_USER_HEADER);
		const mailboxId = request.headers.get(SOCKET_MAILBOX_HEADER);
		const rawToken = request.headers.get(SOCKET_TOKEN_HEADER);
		const tokenId = rawToken && /^[A-Za-z0-9_-]{1,100}$/.test(rawToken) ? rawToken : null;
		if (!user || !mailboxId) return new Response("Missing socket identity", { status: 400 });
		const { 0: client, 1: server } = new WebSocketPair();
		const tags = tokenId ? [user, SOCKET_TOKEN_TAG + tokenId] : [user];
		this.ctx.acceptWebSocket(server, tags);
		server.serializeAttachment({ user, mailboxId, tokenId, checkedAt: Date.now() } satisfies SocketInfo);
		// Re-check access on a timer, not only when the client happens to send a ping.
		await this.scheduleAlarm();
		return new Response(null, { status: 101, webSocket: client });
	}

	/** Closes the live sockets of a user who lost access, or every socket when the mailbox is deleted. */
	async revokeSockets(userEmail?: string): Promise<void> {
		for (const ws of userEmail ? this.ctx.getWebSockets(userEmail) : this.ctx.getWebSockets()) {
			try {
				ws.close(SOCKET_REVOKED, "Access revoked");
			} catch {
				// Already closed.
			}
		}
	}

	/** Closes the sockets opened with one API token, when that token is revoked. */
	async revokeTokenSockets(tokenId: string): Promise<void> {
		for (const ws of this.ctx.getWebSockets(SOCKET_TOKEN_TAG + tokenId)) {
			try {
				ws.close(SOCKET_REVOKED, "Access revoked");
			} catch {
				// Already closed.
			}
		}
	}

	/**
	 * Re-checks every open socket against the current directory and token rows.
	 * Runs from the alarm so a revocation reaches an idle reader too.
	 */
	private async recheckSockets(): Promise<void> {
		const sockets = this.ctx.getWebSockets();
		if (!sockets.length) return;
		const registry = getRegistry(this.env);
		const adminCache = new Map<string, boolean>();
		const now = Date.now();
		for (const ws of sockets) {
			const info = ws.deserializeAttachment() as SocketInfo | null;
			if (!info) {
				ws.close(SOCKET_REVOKED, "Access revoked");
				continue;
			}
			// Another alarm may have checked it already.
			if (now - info.checkedAt < SOCKET_RECHECK_MS) continue;
			let allowed = true;
			if (info.tokenId) {
				const token = await registry.getApiToken(info.tokenId);
				allowed =
					!!token &&
					!token.revokedAt &&
					(token.expiresAt === null || token.expiresAt > Date.now()) &&
					(token.mailboxIds.length === 0 || token.mailboxIds.includes(info.mailboxId));
			}
			if (allowed) {
				let admin = adminCache.get(info.user);
				if (admin === undefined) {
					admin = await this.isAdminAddress(info.user);
					adminCache.set(info.user, admin);
				}
				allowed = !!(await registry.roleFor(info.mailboxId, info.user, admin));
			}
			if (!allowed) {
				ws.close(SOCKET_REVOKED, "Access revoked");
				continue;
			}
			ws.serializeAttachment({ ...info, checkedAt: Date.now() } satisfies SocketInfo);
		}
	}

	/**
	 * Erases everything a deleted mailbox owns: open sockets, R2 objects (raw
	 * messages, large bodies, attachments and import files) and this Durable
	 * Object's storage. Idempotent, so the registry alarm can retry after a
	 * failure without losing track of what is left.
	 */
	async purgeAll(): Promise<void> {
		// The registry alarm and a manual call can overlap; one purge is enough.
		this.purgeRun ??= this.purgeOnce().finally(() => {
			this.purgeRun = null;
		});
		return this.purgeRun;
	}

	private async purgeOnce(): Promise<void> {
		await this.revokeSockets();
		const mailboxId = this.ctx.id.name;
		if (!mailboxId) throw new Error("This mailbox has no ID");

		// Abort uploads still in flight so R2 doesn't keep their parts around. The
		// table is gone once a previous run reached deleteAll, which is safe here.
		const hasImports = this.sql
			.exec<{ n: number }>("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'imports'")
			.one().n;
		if (hasImports) {
			const uploading = this.sql
				.exec<{ id: string; r2_key: string }>("SELECT id, r2_key FROM imports WHERE status = 'uploading'")
				.toArray();
			for (const row of uploading) {
				const uploadId = await this.ctx.storage.get<string>(IMPORT_UPLOAD_KEY + row.id);
				if (!uploadId) continue;
				await this.env.BUCKET.resumeMultipartUpload(row.r2_key, uploadId)
					.abort()
					.catch(() => {});
			}
		}

		for (const prefix of [`mailboxes/${mailboxId}/`, `imports/${mailboxId}/`, `backups/${mailboxId}/`]) {
			let cursor: string | undefined;
			do {
				const page = await this.env.BUCKET.list({ prefix, cursor, limit: 1000 });
				if (page.objects.length) await this.env.BUCKET.delete(page.objects.map((object) => object.key));
				cursor = page.truncated ? page.cursor : undefined;
			} while (cursor);
		}

		// Last, so a failed R2 delete leaves the keys findable on the next attempt.
		await this.ctx.storage.deleteAll();
	}

	async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
		if (message !== "ping") return;
		// The alarm re-checks access on a timer, so a ping only keeps the connection warm.
		ws.send("pong");
	}

	async webSocketClose(ws: WebSocket, code: number): Promise<void> {
		ws.close(code === 1005 ? 1000 : code, "closing");
	}

	private broadcast(event: MailboxEvent): void {
		const payload = JSON.stringify(event);
		for (const ws of this.ctx.getWebSockets()) {
			try {
				ws.send(payload);
			} catch {
				// Socket already closed; the runtime cleans it up.
			}
		}
	}
}

/** Trusted headers the Worker sets on /events before forwarding the upgrade. */
export const SOCKET_USER_HEADER = "X-Mailbox-User";
export const SOCKET_MAILBOX_HEADER = "X-Mailbox-Id";
/** The API token that opened the socket, when one did. */
export const SOCKET_TOKEN_HEADER = "X-Mailbox-Token";
/** Close code for a socket whose user lost access to the mailbox. */
const SOCKET_REVOKED = 4403;
/** How often the alarm re-checks an open socket's access. */
const SOCKET_RECHECK_MS = 5 * 60_000;
/** Tag prefix so a revoked token's sockets can be closed directly. */
const SOCKET_TOKEN_TAG = "token:";

interface SocketInfo {
	user: string;
	mailboxId: string;
	tokenId?: string | null;
	checkedAt: number;
}

export function getMailbox(env: Env, mailboxId: string): DurableObjectStub<MailboxDO> {
	const ns = env.MAILBOX as DurableObjectNamespace<MailboxDO>;
	return ns.get(ns.idFromName(mailboxId));
}
