import { type Context, Hono } from "hono";
import { z } from "zod";
import {
	ADDRESS_BOOK_LIMITS,
	MAIL_MERGE_LIMITS,
	type AdminHealth,
	type AdminJobs,
	type InboundReplayResult,
	type ApiToken,
	type ApprovalCount,
	type ApprovalDetail,
	type ApprovalSummary,
	type AssignThreadResult,
	type AuditEntry,
	type Contact,
	type ContactGroup,
	type ContactGroupSummary,
	type CreateApiTokenResponse,
	type DomainHealth,
	type DirectoryUsers,
	type DraftDetail,
	type ImportContactsResult,
	type MailboxBackup,
	type MailboxBackupSettings,
	type OtherContact,
	type SavedContact,
	type MailFilter,
	type FilterPreview,
	type FilterActions,
	type Label,
	type MailMerge,
	type MailMergeSummary,
	type MailboxSettings,
	type MailboxUsage,
	type Me,
	type RetentionPreview,
	type RetentionRunResult,
	type ModifyResult,
	type MessageDelivery,
	type ImportJob,
	type CreateImportResponse,
	type ImportPartResponse,
	type ScreenerActionResult,
	type ScreenerSender,
	type StartMailboxBackupResponse,
	ALL_SCOPES,
	AUDIT_ACTIONS,
	BACKUP_FORMAT,
	IMPORT_LIMITS,
	MAILBOX_BACKUP_KEEP_MAX,
	MAILBOX_BACKUP_KEEP_MIN,
	SEND_LIMITS,
	type Scope,
	type SendResult,
	type ThreadDetail,
	type ThreadNote,
	type ThreadPage,
	type UnifiedThreadPage,
	UNDO_SEND_CHOICES,
	RETENTION_DAYS_MAX,
	RETENTION_DAYS_MIN,
	THREAD_NOTE_MAX_LENGTH,
	THREAD_MENTIONS_MAX,
} from "../../shared/api";
import { addressInDomains, domainOf, isValidAddress, isValidDomain, normalizeAddress } from "../../shared/address";
import { checkOutboundUrl } from "../../shared/outbound-url";
import { APP_VERSION } from "../../shared/version";
import {
	ANALYTICS_DAYS,
	DEFAULT_ANALYTICS_DAYS,
	type AnalyticsDays,
	type AnalyticsResponse,
} from "../../shared/analytics";
import { authenticateRequest, canUseMailbox, hashTokenSecret, hasScope, isAdminEmail, isAdminForMailboxes, isAdminRequest, isAgent, newTokenSecret, TOKEN_PREFIX } from "../auth/principal";
import { exportEmlZip, exportFilename, exportMbox, exportMessageBytes } from "../email/export";
import { createZip, uniqueNames, type ZipEntry } from "../email/zip";
import { mailboxAiRoutes } from "../../extensions/ai/routes";
import { extensionRoutes } from "../../extensions/routes";
import { getTrackingSettings } from "../../extensions/tracking/routes";
import { HttpError } from "../lib/http";
import { logRequestError } from "../lib/log";
import { type AppEnv, audit, auditRouteClass, parseBody, parseOptionalBody, rateLimit } from "./common";
import { eventRoutes } from "./events";
import { emailEventSetupStatus, removeEmailEventSubscription, subscribeEmailEvents } from "./events-setup";
import { getSetupStatus } from "./setup";
import { adminJobs } from "./jobs";
import { repairInbound } from "../email/repair";
import { webhookRoutes } from "./webhooks";
import { parseVCards, toVCards } from "../../shared/vcard";
import { pushRoutes } from "./push";
import { updateRoutes } from "./update";
import { MAX_QUERY_LENGTH } from "../../shared/search";
import { isSafeImportFilename, messageKeys } from "../mailbox/keys";
import { getMailbox, SOCKET_MAILBOX_HEADER, SOCKET_TOKEN_HEADER, SOCKET_USER_HEADER } from "../mailbox/MailboxDO";
import { mailboxBackupKeys } from "../backup/keys";
import { zipStreams } from "../backup/archive";
import { readIdempotencyKey, runIdempotent } from "../mailbox/idempotency";
import { sendDraftAs } from "../mailbox/agent-send";
import { getRegistry, type Result } from "../registry/RegistryDO";


const domainSchema = z.string().refine(isValidDomain, "Invalid domain");
const addressSchema = z.string().refine(isValidAddress, "Invalid email address");

const CreateMailboxBody = z.object({
	address: addressSchema,
	displayName: z.string().trim().min(1).max(100),
	ownerEmail: addressSchema.optional(),
});
const CreateAliasBody = z.object({
	address: addressSchema,
	mailboxId: z.string().min(1).max(100),
	displayName: z.string().trim().max(100).default(""),
});
const AliasNameBody = z.object({ displayName: z.string().trim().max(100) });
const CatchAllBody = z.object({ mailboxId: z.string().min(1).max(100).nullable() });
const SetMemberBody = z.object({ email: addressSchema, role: z.enum(["owner", "member", "viewer"]) });
const MailboxMemberBody = z.object({ role: z.enum(["owner", "member", "viewer"]) });
const DisplayNameBody = z.object({ displayName: z.string().trim().min(1).max(100) });
const ListThreadsQuery = z.object({
	label: z.string().min(1).max(100).default("INBOX"),
	/** A Gmail-style search; when present, `label` is ignored. */
	q: z.string().max(MAX_QUERY_LENGTH).optional(),
	/** The browser's Date#getTimezoneOffset(), for date operators. */
	tz: z.coerce.number().int().min(-1000).max(1000).default(0),
	cursor: z.string().max(200).optional(),
	limit: z.coerce.number().int().min(1).max(100).default(50),
});

const Id = z.string().min(1).max(100);
const LabelIds = z.array(Id).max(20).default([]);
const ModifyThreadsBody = z.union([
	z.object({
		threadIds: z.array(Id).min(1).max(500),
		addLabelIds: LabelIds,
		removeLabelIds: LabelIds,
	}),
	/** Apply to every thread in a folder ("select all" past the loaded page). */
	z.object({
		labelId: Id,
		addLabelIds: LabelIds,
		removeLabelIds: LabelIds,
	}),
]);
const ModifyMessagesBody = z.object({
	changes: z
		.array(z.object({ messageId: Id, addLabelIds: LabelIds, removeLabelIds: LabelIds }))
		.min(1)
		.max(10_000),
});
const DeleteThreadsBody = z.union([
	z.object({ threadIds: z.array(Id).min(1).max(500) }),
	/** "Empty Trash" / "Empty Spam". */
	z.object({ labelId: z.enum(["TRASH", "SPAM"]) }),
]);
const LabelName = z
	.string()
	.trim()
	.min(1, "Label name is required")
	.max(100, "Label names can be at most 100 characters")
	.refine((n) => !/[\u0000-\u001f]/.test(n), "Label name contains invalid characters");
const LabelColor = z
	.string()
	.regex(/^#[0-9a-f]{6}$/i, "Colour must look like #1a73e8")
	.nullable();
const CreateLabelBody = z.object({ name: LabelName, color: LabelColor.default(null) });
const UpdateLabelBody = z
	.object({ name: LabelName.optional(), color: LabelColor.optional() })
	.refine((b) => b.name !== undefined || b.color !== undefined, "Nothing to update");

const Recipient = z.object({
	name: z
		.string()
		.max(200)
		.transform((n) => n.replace(/[\r\n"<>]+/g, " ").trim())
		.default(""),
	address: addressSchema,
});
const Recipients = z.array(Recipient).max(SEND_LIMITS.recipients).default([]);
/** Keeps a draft row well under the 2 MB SQLite row limit (HTML plus its text version). */
const MAX_DRAFT_HTML = 300_000;
const DraftFieldsBody = z.object({
	to: Recipients,
	cc: Recipients,
	bcc: Recipients,
	subject: z.string().max(SEND_LIMITS.subjectChars).default(""),
	html: z.string().max(MAX_DRAFT_HTML, "The message is too long").default(""),
	trackOpens: z.boolean().optional(),
	/** The mailbox's own address or one of its aliases. */
	from: addressSchema.optional(),
});
const CreateDraftBody = DraftFieldsBody.extend({
	parent: z.object({ messageId: Id, kind: z.enum(["reply", "forward"]) }).optional(),
});
const UpdateDraftBody = DraftFieldsBody.extend({ version: z.number().int().min(0).optional() });
const Timestamp = z.number().int().min(0).max(8.64e15);
/** `at` schedules the send for that time; without it the undo-send delay applies. */
const SendBody = z.object({ at: Timestamp.optional() });
const VacationBody = z
	.object({
		enabled: z.boolean(),
		subject: z.string().max(SEND_LIMITS.subjectChars),
		message: z.string().max(20_000),
		startAt: Timestamp.nullable(),
		endAt: Timestamp.nullable(),
		contactsOnly: z.boolean(),
	})
	.refine((v) => !v.enabled || v.message.trim().length > 0, "Write a message for the vacation reply")
	.refine((v) => v.startAt === null || v.endAt === null || v.startAt <= v.endAt, "The last day is before the first day");
const retentionAge = z.number().int().min(RETENTION_DAYS_MIN).max(RETENTION_DAYS_MAX).nullable();
const RetentionPolicyBody = z.object({
	archiveAfterDays: retentionAge.default(null),
	trashAfterDays: retentionAge.default(null),
	keepStarred: z.boolean().default(true),
});
const RetentionBody = RetentionPolicyBody.extend({ enabled: z.boolean().default(false) }).superRefine((value, ctx) => {
	if (value.enabled && value.archiveAfterDays === null && value.trashAfterDays === null) {
		ctx.addIssue({ code: "custom", message: "Choose an archive or delete age" });
	}
	if (value.archiveAfterDays !== null && value.trashAfterDays !== null && value.trashAfterDays < value.archiveAfterDays) {
		ctx.addIssue({ code: "custom", message: "Delete must be at least as old as archive" });
	}
});
const SettingsBody = z.object({
	signature: z.string().max(10_000).optional(),
	spamFilter: z.boolean().optional(),
	screener: z.boolean().optional(),
	vacation: VacationBody.optional(),
	undoSendSeconds: z
		.number()
		.int()
		.refine((n) => (UNDO_SEND_CHOICES as readonly number[]).includes(n), "Unsupported undo-send delay")
		.optional(),
	agentSend: z.enum(["approve", "draft_only", "auto"]).optional(),
	allowedRecipients: z
		.array(
			z
				.string()
				.trim()
				.max(320)
				.transform((value) => normalizeAddress(value))
				.refine((value) => (value.startsWith("@") ? isValidDomain(value.slice(1)) : isValidAddress(value)), "Enter an address or @domain"),
		)
		.max(1000)
		.optional()
		.transform((values) => (values ? [...new Set(values)] : values)),
	retention: RetentionBody.optional(),
	aliasIdentities: z
		.record(
			addressSchema,
			z.object({
				signature: z.string().max(10_000).optional(),
				replyTo: z
					.union([addressSchema, z.literal("")])
					.nullable()
					.default(null)
					.transform((value) => (value ? normalizeAddress(value) : null)),
			}),
		)
		.refine((value) => Object.keys(value).length <= 1000, "Too many alias identities")
		.optional(),
	defaultFrom: z.union([addressSchema, z.null()]).optional(),
});
const SnoozeBody = z.object({
	threadIds: z.array(Id).min(1).max(500),
	until: Timestamp,
});
const ThreadIdsBody = z.object({ threadIds: z.array(Id).min(1).max(500) });
/** Triage: who a conversation belongs to, and the notes kept on it. */
const AssignThreadBody = z.object({ to: addressSchema.nullable() });
const ThreadNoteBody = z.object({
	body: z.string().trim().min(1, "A note can't be empty").max(THREAD_NOTE_MAX_LENGTH),
	/** Members named with @; the API checks they can actually read the note. */
	mentions: z.array(addressSchema).max(THREAD_MENTIONS_MAX).default([]),
});
const FilterActionsBody = z.object({
	archive: z.boolean().default(false),
	markRead: z.boolean().default(false),
	star: z.boolean().default(false),
	important: z.boolean().default(false),
	trash: z.boolean().default(false),
	labelId: Id.nullable().default(null),
	forwardTo: z
		.string()
		.trim()
		.max(320)
		.refine((value) => value === "" || isValidAddress(value), "Enter a valid forwarding address")
		.transform((value) => (value ? normalizeAddress(value) : null))
		.nullable()
		.default(null),
	neverSpam: z.boolean().default(false),
	assignTo: addressSchema.nullable().default(null),
});
const FilterBody = z.object({
	query: z.string().trim().min(1, "A filter needs search criteria").max(MAX_QUERY_LENGTH),
	actions: FilterActionsBody,
	applyToExisting: z.boolean().default(false),
});
const UpdateFilterBody = z
	.object({
		query: z.string().trim().min(1, "A filter needs search criteria").max(MAX_QUERY_LENGTH).optional(),
		actions: FilterActionsBody.optional(),
		enabled: z.boolean().optional(),
	})
	.refine((body) => body.query !== undefined || body.actions !== undefined || body.enabled !== undefined, "Nothing to update");
const ReorderFiltersBody = z.object({ ids: z.array(Id).min(1).max(200) });
const FilterPreviewBody = z.object({
	query: z.string().trim().min(1, "A filter needs search criteria").max(MAX_QUERY_LENGTH),
});
const ContactsQuery = z.object({
	q: z.string().max(200).default(""),
	limit: z.coerce.number().int().min(1).max(20).default(8),
});
/** Analytics: a fixed range and the browser's timezone offset, like search. */
const AnalyticsQuery = z.object({
	days: z.coerce
		.number()
		.int()
		.refine((value): value is AnalyticsDays => (ANALYTICS_DAYS as readonly number[]).includes(value), "days must be 7, 30 or 90")
		.default(DEFAULT_ANALYTICS_DAYS),
	tz: z.coerce.number().int().min(-1000).max(1000).default(0),
});
const BlockSenderBody = z.object({ value: z.string().trim().min(1, "Enter an address or domain").max(320) });
const ScreenerActionBody = z.object({ action: z.enum(["allow", "block"]) });

const CreateApiTokenBody = z.object({
	name: z.string().trim().min(1, "Give the token a name").max(100),
	email: addressSchema,
	scopes: z.array(z.enum(ALL_SCOPES)).min(1, "Choose at least one scope").max(ALL_SCOPES.length),
	mailboxIds: z.array(Id).max(1000).default([]),
	/** Days until it stops working; omitted means it doesn't expire. */
	expiresInDays: z.number().int().min(1).max(3650).optional(),
});
const ApprovalQuery = z.object({
	status: z.enum(["pending", "approved", "rejected", "sent", "failed"]).optional(),
	limit: z.coerce.number().int().min(1).max(200).default(50),
	/** `count=1` answers `{count}` for the sidebar badge instead of a list. */
	count: z
		.union([z.literal("1"), z.literal("true")])
		.optional()
		.transform((value) => value !== undefined),
});
const ApprovalEditBody = z
	.object({
		to: z.array(Recipient).max(SEND_LIMITS.recipients).optional(),
		cc: z.array(Recipient).max(SEND_LIMITS.recipients).optional(),
		bcc: z.array(Recipient).max(SEND_LIMITS.recipients).optional(),
		subject: z.string().max(SEND_LIMITS.subjectChars).optional(),
		html: z.string().max(MAX_DRAFT_HTML, "The message is too long").optional(),
		/** The identity of the content the editor saw, when the client sends one. */
		binding: z.string().min(1).max(128).optional(),
	})
	.refine(
		(body) =>
			body.to !== undefined ||
			body.cc !== undefined ||
			body.bcc !== undefined ||
			body.subject !== undefined ||
			body.html !== undefined,
		"Nothing to update",
	);
const ApprovalDecisionBody = z.object({ binding: z.string().min(1).max(128).optional() });
const ApprovalNoteBody = z.object({ note: z.string().trim().max(1000).optional() });

const BackupDomainBody = z.object({
	domain: domainSchema,
	createdAt: Timestamp,
	catchAllMailboxId: Id.nullable(),
});
const BackupMailboxBody = z.object({
	id: Id,
	address: addressSchema,
	domain: domainSchema,
	displayName: z.string().max(100),
	createdAt: Timestamp,
});
const BackupAliasBody = z.object({
	address: addressSchema,
	mailboxId: Id,
	displayName: z.string().max(100).default(""),
	createdAt: Timestamp,
});
const BackupMemberBody = z.object({
	mailboxId: Id,
	userEmail: addressSchema,
	role: z.enum(["owner", "member", "viewer"]),
	createdAt: Timestamp,
});
const BackupWebhookBody = z.object({
	id: Id,
	name: z.string().max(100),
	url: z.string().max(2048),
	events: z.array(z.string().max(50)).max(100),
	mailboxIds: z.array(Id).max(1000),
	secretSealed: z.string().min(1).max(20_000),
	enabled: z.boolean(),
	createdAt: Timestamp,
	createdBy: addressSchema,
});
const BackupBody = z.object({
	format: z.literal(BACKUP_FORMAT),
	version: z.literal(1),
	exportedAt: Timestamp,
	domains: z.array(BackupDomainBody).max(1000),
	mailboxes: z.array(BackupMailboxBody).max(10_000),
	aliases: z.array(BackupAliasBody).max(10_000),
	members: z.array(BackupMemberBody).max(50_000),
	webhooks: z.array(BackupWebhookBody).max(1000),
});
const RestoreBody = z.object({ dryRun: z.boolean().default(false), backup: BackupBody });

const SavedContactBody = z.object({
	name: z.string().max(ADDRESS_BOOK_LIMITS.name).default(""),
	emails: z.array(z.string().max(320)).max(ADDRESS_BOOK_LIMITS.emailsPerContact).default([]),
	phone: z.string().max(ADDRESS_BOOK_LIMITS.phone).default(""),
	company: z.string().max(ADDRESS_BOOK_LIMITS.company).default(""),
	notes: z.string().max(ADDRESS_BOOK_LIMITS.notes).default(""),
});
const DeleteContactsBody = z.object({ contactIds: z.array(Id).min(1).max(ADDRESS_BOOK_LIMITS.contacts) });
/** A .vcf file's text; the JSON body limit (1 MiB) caps it. */
const ImportContactsBody = z.object({ vcf: z.string().min(1, "The file is empty") });
const AddressBookQuery = z.object({ q: z.string().max(200).default("") });
const GroupMemberBody = z.object({
	name: z.string().max(ADDRESS_BOOK_LIMITS.groupMemberName).default(""),
	address: z.string().min(1).max(320),
});
const ContactGroupBody = z.object({
	name: z.string().min(1, "Give the group a name").max(ADDRESS_BOOK_LIMITS.groupName),
	members: z.array(GroupMemberBody).min(1, "Add at least one member").max(ADDRESS_BOOK_LIMITS.membersPerGroup),
});
const ContactGroupsQuery = z.object({
	q: z.string().max(200).default(""),
	limit: z.coerce.number().int().min(1).max(ADDRESS_BOOK_LIMITS.groups).default(ADDRESS_BOOK_LIMITS.groups),
});
const MailMergeBody = z.object({
	subject: z.string().min(1, "Add a subject").max(MAIL_MERGE_LIMITS.subjectChars),
	html: z.string().min(1, "Add a message body").max(MAIL_MERGE_LIMITS.htmlChars),
	recipients: z
		.array(z.object({ name: z.string().max(ADDRESS_BOOK_LIMITS.groupMemberName).default(""), address: z.string().min(1).max(320) }))
		.min(1, "Add at least one recipient")
		.max(MAIL_MERGE_LIMITS.recipients),
	from: z.string().max(320).optional(),
});
const OtherContactsQuery = z.object({
	q: z.string().max(200).default(""),
	limit: z.coerce.number().int().min(1).max(1000).default(200),
});
const CreateImportBody = z.object({
	kind: z.enum(["mbox", "eml", "zip"]),
	filename: z.string().refine(isSafeImportFilename, "Enter a file name without a path"),
	/** Whole file; the part uploads carry it in pieces. */
	size: z.number().int().positive(),
});
const CompleteImportBody = z.object({
	parts: z
		.array(z.object({ partNumber: z.number().int().min(1).max(IMPORT_LIMITS.maxParts), etag: z.string().min(1).max(200) }))
		.min(1)
		.max(IMPORT_LIMITS.maxParts)
		.refine((parts) => new Set(parts.map((p) => p.partNumber)).size === parts.length, "Part numbers must be unique"),
});

/** Uploads are read into memory; Email Service caps the whole message at 25 MiB anyway. */
const MAX_UPLOAD_BYTES = SEND_LIMITS.messageBytes;

/** Mail content is attacker-controlled: never let the browser sniff or run it on our origin. */
const UNTRUSTED_CONTENT_HEADERS = {
	"X-Content-Type-Options": "nosniff",
	"Content-Security-Policy": "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'",
	"Cache-Control": "private, max-age=3600",
};
const SAFE_INLINE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp", "image/avif"]);

/**
 * Types the browser may preview. HTML, SVG and anything scriptable are left
 * out: serving them inline on our origin would be a cross-site scripting risk.
 * Text is always labelled text/plain, whatever the sender called it.
 */
const PREVIEW_TEXT_TYPES = new Set([
	"text/plain",
	"text/csv",
	"text/markdown",
	"text/calendar",
	"text/xml",
	"application/json",
	"application/xml",
]);

function previewType(mimeType: string): string | null {
	if (SAFE_INLINE_TYPES.has(mimeType)) return mimeType;
	if (mimeType === "application/pdf") return "application/pdf";
	if (PREVIEW_TEXT_TYPES.has(mimeType)) return "text/plain; charset=utf-8";
	return null;
}

/** A filename that is safe inside a ZIP entry. */
function zipSafeName(name: string): string {
	const clean = name.replace(/[\u0000-\u001f/\\]+/g, "_").trim().slice(0, 200);
	return clean && clean !== "." && clean !== ".." ? clean : "attachment";
}

function contentDisposition(type: "inline" | "attachment", filename: string): string {
	const ascii = filename.replace(/[^\x20-\x7e]|["\\]/g, "_");
	const encoded = encodeURIComponent(filename).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
	return `${type}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/** How many conversations one export may name in the URL. */
const MAX_EXPORT_THREADS = 500;

/**
 * The `threads` query of an export: absent means the whole mailbox, present but empty is a
 * client mistake. IDs are de-duplicated and capped so the URL stays manageable.
 */
function exportThreadIds(c: Context<AppEnv>): string[] | undefined {
	const raw = c.req.query("threads");
	if (raw === undefined) return undefined;
	const ids = [...new Set(raw.split(",").map((id) => id.trim()).filter(Boolean))];
	if (!ids.length) throw new HttpError(400, "Choose at least one conversation to export");
	if (ids.length > MAX_EXPORT_THREADS) throw new HttpError(400, `Export at most ${MAX_EXPORT_THREADS} conversations at once`);
	return ids;
}

/** For sends, uploads and exports, on top of the general budget. */
const heavy = (c: Context<AppEnv>) => rateLimit(c.env.HEAVY_LIMITER, c.get("identity").email);

function unwrap<T>(result: Result<T>): T {
	if (result.ok) return result.value;
	const status = { not_found: 404, conflict: 409, invalid: 400, too_large: 413, rejected: 422, unavailable: 503, forbidden: 403 } as const;
	throw new HttpError(status[result.code], result.message);
}

export const api = new Hono<AppEnv>().basePath("/api");

const REQUEST_ID_HEADER = "X-Request-Id";

api.onError(async (err, c) => {
	const status = err instanceof HttpError ? err.status : 500;
	const requestId = c.get("requestId") ?? crypto.randomUUID();
	c.header(REQUEST_ID_HEADER, requestId);
	// A refused or failed administrative action is part of the trail too. It is
	// recorded here because Hono turns a route error into a response before the
	// admin router's own middleware sees it again.
	const path = c.req.path;
	const administrative = /^\/api\/(admin|tokens|webhooks)(\/|$)/.test(path);
	if (administrative) {
		const identity = c.get("identity");
		const mutating = c.req.method !== "GET" && c.req.method !== "HEAD";
		if (identity && (mutating || status === 403)) {
			// The target is the route class, not the raw path: a caller must not be
			// able to write arbitrary text into the shared audit history.
			await audit(c, status === 403 ? "admin.denied" : "admin.failed", auditRouteClass(path), {
				method: c.req.method,
				status,
				error: err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300),
			});
		}
	}
	logRequestError({ requestId, method: c.req.method, path, status });
	if (err instanceof HttpError) {
		if (err.status === 429) c.header("Retry-After", "60");
		return c.json({ error: err.message }, err.status);
	}
	return c.json({ error: "Internal error" }, 500);
});
api.notFound((c) => {
	c.header(REQUEST_ID_HEADER, c.get("requestId") ?? crypto.randomUUID());
	return c.json({ error: "Not found" }, 404);
});

// Every API answer, including an error, carries the ID of the request that made it.
api.use("*", async (c, next) => {
	const requestId = crypto.randomUUID();
	c.set("requestId", requestId);
	c.header(REQUEST_ID_HEADER, requestId);
	try {
		await next();
	} finally {
		c.header(REQUEST_ID_HEADER, requestId);
	}
});

// Answers without signing in, so an operator can read the running version with curl.
api.get("/health", (c) => c.json<AdminHealth>({ ok: true, version: APP_VERSION, checks: [] }));

// The UI is served from this same origin, so a browser request from anywhere
// else that changes state (or opens a WebSocket) is cross-site and refused.
api.use("*", async (c, next) => {
	const origin = c.req.header("Origin");
	const unsafe = c.req.method !== "GET" && c.req.method !== "HEAD";
	const websocket = c.req.header("Upgrade")?.toLowerCase() === "websocket";
	if (origin && (unsafe || websocket) && origin !== new URL(c.req.url).origin) {
		throw new HttpError(403, "Cross-origin request refused");
	}
	await next();
});

// Everything below requires a signed-in user, and each user has a request budget.
api.use("*", async (c, next) => {
	const identity = await authenticateRequest(c.req.raw, c.env);
	c.set("identity", identity);
	await rateLimit(c.env.API_LIMITER, identity.email);
	await next();
});

/** What a token needs for a request. Browser users are checked by their role instead. */
type Requirement = { any: Scope[] } | "deny";

const READ: Requirement = { any: ["mail:read"] };
const DRAFT: Requirement = { any: ["mail:draft"] };
const ORGANISE: Requirement = { any: ["mail:organize", "mailboxes:manage"] };
/** Changing how the mailbox itself behaves, including who may send and where mail is forwarded. */
const MANAGE: Requirement = { any: ["mailboxes:manage"] };

/**
 * An explicit table, not a default-allow: a route added later is closed to
 * tokens until it is described here.
 */
export function requiredScopes(method: string, path: string): Requirement {
	if (path === "/tokens" || path.startsWith("/tokens/")) return { any: ["admin"] };
	if (path === "/admin" || path.startsWith("/admin/")) return { any: ["admin"] };
	if (path === "/webhooks" || path.startsWith("/webhooks/")) return { any: ["webhooks:manage"] };
	if (method === "GET" || method === "HEAD") return READ;

	const mailbox = /^\/mailboxes\/[^/]+(\/.*)?$/.exec(path);
	if (mailbox) {
		const suffix = mailbox[1] ?? "";
		if (suffix === "/drafts" || suffix.startsWith("/drafts/")) {
			if (/^\/drafts\/[^/]+\/(send|cancel-send)$/.test(suffix)) return { any: ["mail:send"] };
			return DRAFT;
		}
		if (suffix === "/approvals" || suffix.startsWith("/approvals/")) {
			// Only a person may decide; a token with every scope included is refused.
			if (/\/(approve|reject)$/.test(suffix)) return "deny";
			return DRAFT;
		}
		if (suffix === "/imports" || suffix.startsWith("/imports/")) return ORGANISE;
		// Mailbox settings decide the approval policy and other people's powers,
		// so they are not part of the ordinary organise grant.
		if (suffix === "/settings" || suffix.startsWith("/settings/")) return MANAGE;
		// The AI assistant only reads mail, even though its requests are POSTs.
		if (suffix === "/ai" || suffix.startsWith("/ai/")) return READ;
		if (
			[
				"/threads",
				"/messages",
				"/labels",
				"/filters",
				"/blocked-senders",
				"/screener",
				"/address-book",
			].some((prefix) => suffix === prefix || suffix.startsWith(`${prefix}/`))
		) {
			return ORGANISE;
		}
		return "deny";
	}
	return "deny";
}

api.use("*", async (c, next) => {
	const identity = c.get("identity");
	if (isAgent(identity)) {
		const requirement = requiredScopes(c.req.method, c.req.path.replace(/^\/api/, ""));
		if (requirement === "deny") throw new HttpError(403, "This API token may not do that");
		if (!requirement.any.some((scope) => hasScope(identity, scope))) {
			throw new HttpError(403, `This API token needs the ${requirement.any.join(" or ")} scope`);
		}
	}
	await next();
});

api.get("/me", async (c) => {
	const identity = c.get("identity");
	const seesAllMailboxes = await isAdminForMailboxes(c.env, identity);
	const isAdmin = await isAdminRequest(c.env, identity);
	const mailboxes = (await getRegistry(c.env).mailboxesFor(identity.email, seesAllMailboxes)).filter((mailbox) =>
		canUseMailbox(identity, mailbox.id),
	);
	return c.json<Me>({
		email: identity.email,
		// What the /api/me caller itself may administer (a token needs the admin scope).
		isAdmin,
		mailboxes: mailboxes.map((mailbox) => ({
			...mailbox,
			trackingByDefault: addressInDomains(mailbox.address, c.env.TRACK_BY_DEFAULT_DOMAINS),
		})),
	});
});

// ---- One view over every mailbox the caller can open -----------------------

/**
 * The inbox (or a search) across every accessible mailbox. Each mailbox is
 * asked for the same keyset cursor and page size, the answers are merged by
 * `last_message_at`, and the last row taken becomes the next cursor. A mailbox
 * with more rows behind its cursor just answers the next request.
 */
api.get("/unified/threads", async (c) => {
	const query = ListThreadsQuery.safeParse(c.req.query());
	if (!query.success) throw new HttpError(400, query.error.issues.map((i) => i.message).join("; "));
	const { label, q, tz, cursor, limit } = query.data;
	const identity = c.get("identity");
	const isAdmin = await isAdminForMailboxes(c.env, identity);
	const entries = (await getRegistry(c.env).mailboxesFor(identity.email, isAdmin)).filter((mailbox) =>
		canUseMailbox(identity, mailbox.id),
	);
	if (!entries.length) return c.json<UnifiedThreadPage>({ threads: [], nextCursor: null });

	const pages = await Promise.all(
		entries.map(async (entry) => {
			const stub = getMailbox(c.env, entry.id);
			const page =
				q !== undefined
					? await stub.search({ query: q, cursor, limit, tzOffsetMinutes: tz, viewer: identity.email })
					: ({ ok: true, value: await stub.listThreads({ labelId: label, cursor, limit, viewer: identity.email }) } as const);
			if (!page.ok) throw new HttpError(400, page.message);
			return { entry, page: page.value };
		}),
	);
	const merged = pages
		.flatMap(({ entry, page }) =>
			page.threads.map((thread) => ({
				...thread,
				mailboxId: entry.id,
				mailboxAddress: entry.address,
				mailboxDisplayName: entry.displayName,
			})),
		)
		.sort((a, b) => b.lastMessageAt - a.lastMessageAt || b.id.localeCompare(a.id));
	const threads = merged.slice(0, limit);
	const last = threads.at(-1);
	const hasMore = merged.length > limit || pages.some(({ page }) => page.nextCursor !== null);
	return c.json<UnifiedThreadPage>({
		threads,
		nextCursor: last && hasMore ? `${last.lastMessageAt}_${last.id}` : null,
	});
});

// ---- Admin: domains, mailboxes, members ---------------------------------

const admin = new Hono<AppEnv>();
admin.use("*", async (c, next) => {
	if (!(await isAdminRequest(c.env, c.get("identity")))) throw new HttpError(403, "Admins only");
	await next();
});

admin.get("/domains", async (c) => c.json(await getRegistry(c.env).listDomains()));

/** A small readiness check for the operator. It never sends mail or catches errors silently. */
admin.get("/health", async (c) => {
	const checks: { name: string; ok: boolean; detail: string }[] = [];
	try {
		await getRegistry(c.env).listDomains();
		checks.push({ name: "directory", ok: true, detail: "Registry Durable Object answered." });
	} catch (err) {
		checks.push({ name: "directory", ok: false, detail: err instanceof Error ? err.message : String(err) });
	}
	try {
		await c.env.BUCKET.list({ limit: 1 });
		checks.push({ name: "r2", ok: true, detail: "R2 bucket answered." });
	} catch (err) {
		checks.push({ name: "r2", ok: false, detail: err instanceof Error ? err.message : String(err) });
	}
	checks.push({
		name: "email-service",
		ok: !!c.env.EMAIL,
		detail: c.env.EMAIL ? "The Email Service binding is configured." : "The Email Service binding is missing.",
	});
	return c.json<AdminHealth>({ ok: checks.every((check) => check.ok), version: APP_VERSION, checks });
});

/** First-run checklist: configuration and real mail activity, without secrets. */
admin.get("/setup", async (c) => c.json(await getSetupStatus(c.env)));

/** Bounded background-work counts and the newest failures. */
admin.get("/jobs", async (c) => c.json<AdminJobs>(await adminJobs(c.env)));

/** Files an accepted inbound message again through the live delivery path. */
admin.post("/inbound/:id/replay", async (c) => {
	const registry = getRegistry(c.env);
	const job = await registry.getInboundRepair(c.req.param("id"));
	if (!job) throw new HttpError(404, "Inbound message not found");
	const result = await repairInbound(c.env, job, c.executionCtx);
	if (result.status === "stored" || result.status === "duplicate") await registry.resolveInboundRepair(job.id);
	else await registry.recordInboundRepair(job, "failed", result.error);
	await audit(c, "inbound.replayed", job.id, { mailboxId: job.mailboxId, status: result.status });
	return c.json<InboundReplayResult>({ status: result.status, error: "error" in result ? result.error : null });
});

/** Drops an inbound message that cannot be filed, with its raw copy in R2. */
admin.delete("/inbound/:id", async (c) => {
	const registry = getRegistry(c.env);
	const job = await registry.getInboundRepair(c.req.param("id"));
	if (!job) throw new HttpError(404, "Inbound message not found");
	const mailbox = await registry.getMailbox(job.mailboxId);
	// A message filed after all keeps its raw copy; only an unused one is deleted.
	if (!mailbox || !(await getMailbox(c.env, job.mailboxId).hasMessageRow(job.id))) await c.env.BUCKET.delete(job.rawKey);
	await registry.resolveInboundRepair(job.id);
	await audit(c, "inbound.discarded", job.id, { mailboxId: job.mailboxId, size: job.size });
	return c.body(null, 204);
});

/**
 * Email Service event subscriptions. The operator sets EVENTS_SETUP_TOKEN and
 * CLOUDFLARE_ACCOUNT_ID; the button creates one subscription per sending domain.
 */
admin.get("/events", async (c) => c.json(await emailEventSetupStatus(c.env)));
admin.post("/events/subscribe", async (c) => {
	const results = await subscribeEmailEvents(c.env);
	await audit(c, "events.subscribed", "deployment", {
		domains: results.length,
		created: results.filter((result) => result.status === "created").length,
		updated: results.filter((result) => result.status === "updated").length,
		errors: results.filter((result) => result.status === "error").length,
	});
	return c.json({ results });
});

// The people the directory knows about, and the registry-backed admins.
admin.get("/users", async (c) => c.json<DirectoryUsers>({ users: await getRegistry(c.env).directoryUsers() }));

admin.post("/users/:email/admin", async (c) => {
	const email = normalizeAddress(c.req.param("email"));
	if (!isValidAddress(email)) throw new HttpError(400, "Invalid email address");
	const created = await getRegistry(c.env).grantAdmin(email, c.get("identity").email);
	await audit(c, "admin.granted", created.email, { createdBy: created.createdBy });
	return c.json(created, 201);
});

admin.delete("/users/:email/admin", async (c) => {
	const email = normalizeAddress(c.req.param("email"));
	unwrap(await getRegistry(c.env).revokeAdmin(email));
	await audit(c, "admin.revoked", email);
	return c.body(null, 204);
});

// Setup checks that need no outside service: what the directory holds, and
// whether mail has actually arrived or gone out yet.
admin.get("/domains/health", async (c) => {
	const registry = getRegistry(c.env);
	const [domains, mailboxes, aliases] = await Promise.all([
		registry.listDomains(),
		registry.listMailboxes(),
		registry.listAliases(),
	]);
	const maxOf = (values: (number | null)[]) =>
		values.reduce<number | null>((latest, value) => (value === null ? latest : latest === null ? value : Math.max(latest, value)), null);
	const health: DomainHealth[] = [];
	for (const domain of domains) {
		const boxes = mailboxes.filter((m) => m.domain === domain.domain);
		const activity = await Promise.all(
			boxes.map(async (m) => {
				try {
					return await getMailbox(c.env, m.id).activity();
				} catch (err) {
					console.warn("Mailbox activity lookup failed", m.id, String(err));
					return { lastReceivedAt: null, lastSentAt: null };
				}
			}),
		);
		const lastReceivedAt = maxOf(activity.map((a) => a.lastReceivedAt));
		const lastSentAt = maxOf(activity.map((a) => a.lastSentAt));
		const aliasCount = aliases.filter((a) => domainOf(a.address) === domain.domain).length;
		const catchAll = domain.catchAllMailboxId ? boxes.find((m) => m.id === domain.catchAllMailboxId) : undefined;
		health.push({
			domain: domain.domain,
			mailboxCount: boxes.length,
			aliasCount,
			lastReceivedAt,
			lastSentAt,
			checks: [
				{
					id: "mailboxes",
					label: "Mailboxes",
					state: boxes.length ? "ok" : "warn",
					detail: boxes.length ? `${boxes.length} mailbox${boxes.length === 1 ? "" : "es"}` : "Add at least one mailbox on this domain.",
				},
				{
					id: "receiving",
					label: "Receiving",
					state: lastReceivedAt === null ? "info" : "ok",
					detail:
						lastReceivedAt === null
							? "No mail received yet. Turn on Email Routing and point this domain's MX record at Cloudflare."
							: "Mail has arrived.",
				},
				{
					id: "sending",
					label: "Sending",
					state: lastSentAt === null ? "info" : "ok",
					detail: lastSentAt === null ? "No mail sent from this domain yet. Onboard it to Email Service before sending." : "Mail has been sent.",
				},
				{
					id: "catch_all",
					label: "Catch-all",
					state: catchAll ? "ok" : "info",
					detail: catchAll ? `Goes to ${catchAll.address}.` : "Off: mail to unknown addresses on this domain is rejected.",
				},
				{ id: "aliases", label: "Aliases", state: "info", detail: aliasCount ? `${aliasCount} alias${aliasCount === 1 ? "" : "es"}` : "No aliases." },
			],
		});
	}
	return c.json<DomainHealth[]>(health);
});
admin.post("/domains", async (c) => {
	const { domain } = await parseBody(c.req.raw, z.object({ domain: domainSchema }));
	const created = unwrap(await getRegistry(c.env).addDomain(domain));
	await audit(c, "domain.added", created.domain);
	return c.json(created, 201);
});
admin.delete("/domains/:domain", async (c) => {
	const domain = c.req.param("domain");
	unwrap(await getRegistry(c.env).removeDomain(domain));
	// Best effort: a stale provider subscription must not block the removal.
	try {
		const cleanup = await removeEmailEventSubscription(c.env, domain);
		if (cleanup.removed) await audit(c, "events.unsubscribed", domain);
	} catch (err) {
		console.warn("Email event subscription cleanup failed", domain, String(err));
	}
	await audit(c, "domain.removed", domain);
	return c.body(null, 204);
});
// Where mail to an address with no mailbox or alias on this domain goes.
admin.put("/domains/:domain/catch-all", async (c) => {
	const { mailboxId } = await parseBody(c.req.raw, CatchAllBody);
	const domain = c.req.param("domain");
	const saved = unwrap(await getRegistry(c.env).setCatchAll(domain, mailboxId));
	await audit(c, "domain.catch_all", domain, { mailboxId });
	return c.json(saved);
});

// Extra addresses that deliver to a mailbox.
admin.get("/aliases", async (c) => {
	const mailboxId = c.req.query("mailboxId") || undefined;
	return c.json(await getRegistry(c.env).listAliases(mailboxId));
});
admin.post("/aliases", async (c) => {
	const { address, mailboxId, displayName } = await parseBody(c.req.raw, CreateAliasBody);
	const created = unwrap(await getRegistry(c.env).createAlias(address, mailboxId, displayName));
	await audit(c, "alias.created", created.address, { mailboxId, displayName: created.displayName });
	return c.json(created, 201);
});
admin.patch("/aliases/:address", async (c) => {
	const { displayName } = await parseBody(c.req.raw, AliasNameBody);
	const address = c.req.param("address");
	const saved = unwrap(await getRegistry(c.env).setAliasDisplayName(address, displayName));
	await audit(c, "alias.renamed", saved.address, { mailboxId: saved.mailboxId, displayName: saved.displayName });
	return c.json(saved);
});
admin.delete("/aliases/:address", async (c) => {
	const address = c.req.param("address");
	const registry = getRegistry(c.env);
	// Remember where it went, so the mailbox can drop the writing identity we
	// stored for it. A stale setting would otherwise attach to a later alias.
	const alias = (await registry.listAliases()).find((entry) => entry.address === normalizeAddress(address));
	unwrap(await registry.deleteAlias(address));
	if (alias) await getMailbox(c.env, alias.mailboxId).forgetAlias(alias.address);
	await audit(c, "alias.removed", address, alias ? { mailboxId: alias.mailboxId } : null);
	return c.body(null, 204);
});

admin.get("/mailboxes", async (c) => c.json(await getRegistry(c.env).listMailboxes()));
admin.post("/mailboxes", async (c) => {
	const body = await parseBody(c.req.raw, CreateMailboxBody);
	if (!domainOf(body.address)) throw new HttpError(400, "Invalid email address");
	const created = unwrap(await getRegistry(c.env).createMailbox(body));
	await audit(c, "mailbox.created", created.id, { address: created.address, domain: created.domain });
	return c.json(created, 201);
});
admin.patch("/mailboxes/:id", async (c) => {
	const id = c.req.param("id");
	const { displayName } = await parseBody(c.req.raw, DisplayNameBody);
	const saved = unwrap(await getRegistry(c.env).setMailboxDisplayName(id, displayName));
	await audit(c, "mailbox.renamed", id, { displayName: saved.displayName });
	return c.json(saved);
});
admin.delete("/mailboxes/:id", async (c) => {
	const id = c.req.param("id");
	// Stop time-based work and disconnect readers before the directory row disappears.
	await getMailbox(c.env, id).cancelQueuedSends();
	await getMailbox(c.env, id).revokeSockets();
	// Removing the row leaves a tombstone; the registry alarm then erases the mail.
	unwrap(await getRegistry(c.env).deleteMailbox(id));
	await audit(c, "mailbox.deleted", id);
	return c.body(null, 204);
});

admin.get("/mailboxes/:id/members", async (c) => c.json(await getRegistry(c.env).listMembers(c.req.param("id"))));
admin.put("/mailboxes/:id/members", async (c) => {
	const { email, role } = await parseBody(c.req.raw, SetMemberBody);
	const id = c.req.param("id");
	const saved = unwrap(await getRegistry(c.env).setMember(id, email, role));
	// A viewer can't take work, so nothing should stay assigned to them, and no
	// filter should keep routing new mail to them.
	if (role === "viewer") {
		await getMailbox(c.env, id).clearAssignments(saved.userEmail);
		await getMailbox(c.env, id).clearFilterAssignments(saved.userEmail);
	}
	await audit(c, "member.added", id, { email: saved.userEmail, role: saved.role });
	return c.json(saved);
});
admin.delete("/mailboxes/:id/members/:email", async (c) => {
	const id = c.req.param("id");
	const email = normalizeAddress(c.req.param("email"));
	unwrap(await getRegistry(c.env).removeMember(id, email));
	// The former member's queued sends and assignments must not outlive their access,
	// and filters must stop routing new mail to them.
	await getMailbox(c.env, id).cancelQueuedSends(email);
	await getMailbox(c.env, id).clearAssignments(email);
	await getMailbox(c.env, id).clearFilterAssignments(email);
	await getMailbox(c.env, id).revokeSockets(email);
	await audit(c, "member.removed", id, { email });
	return c.body(null, 204);
});

// ---- Admin: mailbox snapshot schedule -------------------------------------

const BackupSettingsBody = z
	.object({
		enabled: z.boolean().optional(),
		hourUtc: z.number().int().min(0).max(23).optional(),
		keep: z.number().int().min(MAILBOX_BACKUP_KEEP_MIN).max(MAILBOX_BACKUP_KEEP_MAX).optional(),
	})
	.refine((body) => body.enabled !== undefined || body.hourUtc !== undefined || body.keep !== undefined, "Nothing to update");

admin.get("/backups/settings", async (c) => c.json<MailboxBackupSettings>(await getRegistry(c.env).getBackupSettings()));

admin.put("/backups/settings", async (c) => {
	const body = await parseBody(c.req.raw, BackupSettingsBody);
	const saved = await getRegistry(c.env).setBackupSettings(body);
	await audit(c, "backup.settings", "backups", { ...saved });
	return c.json<MailboxBackupSettings>(saved);
});

// ---- Admin: mailbox snapshots ---------------------------------------------

const RestoreMailboxBody = z.object({ metadata: z.boolean().default(true) });

admin.get("/mailboxes/:id/backups", async (c) => {
	const id = c.req.param("id");
	if (!(await getRegistry(c.env).getMailbox(id))) throw new HttpError(404, "Mailbox not found");
	return c.json<MailboxBackup[]>(await getRegistry(c.env).listMailboxBackups(id));
});

// Queues a snapshot; the registry alarm does the writing in the background.
admin.post("/mailboxes/:id/backups", async (c) => {
	const id = c.req.param("id");
	if (!(await getRegistry(c.env).getMailbox(id))) throw new HttpError(404, "Mailbox not found");
	const backup = await getRegistry(c.env).enqueueMailboxBackup({ mailboxId: id, trigger: "manual", createdBy: c.get("identity").email });
	await audit(c, "backup.created", backup.id, { mailboxId: id, trigger: "manual", status: backup.status });
	return c.json<StartMailboxBackupResponse>({ backup }, 202);
});

/** One self-contained artifact: `manifest.json` plus the mailbox's `messages.mbox`. */
admin.get("/mailboxes/:id/backups/:backupId/download", async (c) => {
	await heavy(c);
	const id = c.req.param("id");
	const registry = getRegistry(c.env);
	const backup = await registry.getMailboxBackup(c.req.param("backupId"));
	if (!backup || backup.mailboxId !== id) throw new HttpError(404, "Backup not found");
	const keys = mailboxBackupKeys(id, backup.id);
	const [manifest, mbox] = await Promise.all([c.env.BUCKET.get(keys.manifest), c.env.BUCKET.get(keys.mbox)]);
	if (!manifest || !mbox) throw new HttpError(404, "The backup's files are missing");
	const mailbox = await registry.getMailbox(id);
	const base = (mailbox?.address ?? "mailbox").replace(/[^a-z0-9@._-]/gi, "_");
	const day = new Date(backup.createdAt).toISOString().slice(0, 10);
	await audit(c, "backup.downloaded", backup.id, { mailboxId: id });
	return new Response(zipStreams([{ name: "manifest.json", body: manifest.body }, { name: "messages.mbox", body: mbox.body }]), {
		headers: {
			"Content-Type": "application/zip",
			"Content-Disposition": contentDisposition("attachment", `${base}-backup-${day}.zip`),
			"Cache-Control": "no-store",
		},
	});
});

// Merges the snapshot back in: messages are deduplicated by Message-ID, and the
// manifest's settings, labels, filters, blocked senders and contacts are applied.
admin.post("/mailboxes/:id/backups/:backupId/restore", async (c) => {
	const id = c.req.param("id");
	const body = (await parseOptionalBody(c.req.raw, RestoreMailboxBody)) ?? { metadata: true };
	const registry = getRegistry(c.env);
	if (!(await registry.getMailbox(id))) throw new HttpError(404, "Mailbox not found");
	const backup = await registry.getMailboxBackup(c.req.param("backupId"));
	if (!backup || backup.mailboxId !== id) throw new HttpError(404, "Backup not found");
	if (backup.status !== "done") throw new HttpError(409, "This backup hasn't finished yet");
	const keys = mailboxBackupKeys(id, backup.id);
	const mbox = await c.env.BUCKET.head(keys.mbox);
	if (!mbox) throw new HttpError(404, "The backup's files are missing");
	const job = unwrap(
		await getMailbox(c.env, id).startRestore({
			backupId: backup.id,
			manifestKey: keys.manifest,
			mboxKey: keys.mbox,
			size: mbox.size,
			metadata: body.metadata,
			createdAt: backup.createdAt,
		}),
	);
	await audit(c, "mailbox.restored", id, { backupId: backup.id, metadata: body.metadata });
	return c.json<ImportJob>(job, 202);
});

admin.delete("/mailboxes/:id/backups/:backupId", async (c) => {
	const id = c.req.param("id");
	const registry = getRegistry(c.env);
	const backup = await registry.getMailboxBackup(c.req.param("backupId"));
	if (!backup || backup.mailboxId !== id) throw new HttpError(404, "Backup not found");
	await registry.deleteMailboxBackup(backup.id);
	await audit(c, "backup.deleted", backup.id, { mailboxId: id });
	return c.body(null, 204);
});

// What administrators changed, newest first, with optional filters.
const AuditQuery = z.object({
	limit: z.coerce.number().int().min(1).max(5000).default(100),
	action: z.enum(AUDIT_ACTIONS).optional(),
	actor: z.string().trim().max(200).optional(),
	target: z.string().trim().max(200).optional(),
	/** Matches actor, target, detail or action. */
	q: z.string().trim().max(200).optional(),
	since: z.coerce.number().int().optional(),
	until: z.coerce.number().int().optional(),
	before: z.coerce.number().int().optional(),
});

function auditQuery(c: Context<AppEnv>) {
	const query = AuditQuery.safeParse(c.req.query());
	if (!query.success) throw new HttpError(400, query.error.issues.map((i) => i.message).join("; "));
	return query.data;
}

admin.get("/audit", async (c) => {
	return c.json<AuditEntry[]>(await getRegistry(c.env).listAudit(auditQuery(c)));
});

// The filtered log as a file, for an offline review or a compliance record.
admin.get("/audit/export", async (c) => {
	const { limit: _limit, ...filters } = auditQuery(c);
	const format = c.req.query("format") === "csv" ? "csv" : "json";
	const entries: AuditEntry[] = await getRegistry(c.env).listAudit({ ...filters, limit: 5000 });
	const day = new Date().toISOString().slice(0, 10);
	if (format === "json") {
		return c.body(JSON.stringify(entries, null, 2), 200, {
			"Content-Type": "application/json; charset=utf-8",
			"Content-Disposition": contentDisposition("attachment", `cfw-mailbox-audit-${day}.json`),
			"Cache-Control": "no-store",
		});
	}
	const quote = (value: unknown) => `"${String(value ?? "").replace(/"/g, '""')}"`;
	const rows = [
		["createdAt", "action", "actor", "actorKind", "actorToken", "target", "detail"].map(quote).join(","),
		...entries.map((entry) =>
			[
				new Date(entry.createdAt).toISOString(),
				entry.action,
				entry.actor,
				entry.actorKind,
				entry.actorToken ?? "",
				entry.target,
				entry.detail ? JSON.stringify(entry.detail) : "",
			]
				.map(quote)
				.join(","),
		),
	];
	return c.body(`${rows.join("\r\n")}\r\n`, 200, {
		"Content-Type": "text/csv; charset=utf-8",
		"Content-Disposition": contentDisposition("attachment", `cfw-mailbox-audit-${day}.csv`),
		"Cache-Control": "no-store",
	});
});

// The directory as a JSON file: domains, mailboxes, aliases, members and webhooks.
admin.get("/backup", async (c) => {
	const backup = await getRegistry(c.env).exportBackup();
	const name = `cfw-mailbox-backup-${new Date().toISOString().slice(0, 10)}.json`;
	await audit(c, "backup.downloaded", "directory");
	return c.body(JSON.stringify(backup, null, 2), 200, {
		"Content-Type": "application/json; charset=utf-8",
		"Content-Disposition": contentDisposition("attachment", name),
		"Cache-Control": "no-store",
	});
});

// Merge a backup back in. `dryRun` says what would be added without writing.
admin.post("/backup/restore", async (c) => {
	const body = await parseBody(c.req.raw, RestoreBody);
	let selfHost = "";
	try {
		selfHost = new URL(c.req.url).hostname;
	} catch {
		// The request URL is always valid here; the guard covers it anyway.
	}
	for (const endpoint of body.backup.webhooks) {
		const checked = checkOutboundUrl(endpoint.url, { appOrigin: c.env.APP_ORIGIN, selfHosts: [selfHost] });
		if (!checked.ok) throw new HttpError(400, `Webhook ${endpoint.name}: ${checked.reason}`);
	}
	const result = unwrap(await getRegistry(c.env).restoreBackup(body.backup, body.dryRun));
	if (!body.dryRun) await audit(c, "backup.restored", "directory", { ...result.summary });
	return c.json(result);
});

// Which release this is, and whether GitHub has a newer one.
admin.route("/update", updateRoutes);

api.route("/admin", admin);

// ---- API tokens: personal, scoped credentials -----------------------------

async function requireTokenAdmin(c: Context<AppEnv>): Promise<void> {
	const identity = c.get("identity");
	if (identity.kind === "token") {
		if (!hasScope(identity, "admin")) throw new HttpError(403, "Admins only");
		return;
	}
	if (!(await isAdminRequest(c.env, identity))) throw new HttpError(403, "Admins only");
}

api.get("/tokens", async (c) => {
	await requireTokenAdmin(c);
	return c.json<ApiToken[]>(await getRegistry(c.env).listApiTokens());
});

api.post("/tokens", async (c) => {
	await requireTokenAdmin(c);
	const body = await parseBody(c.req.raw, CreateApiTokenBody);
	const registry = getRegistry(c.env);
	const email = normalizeAddress(body.email);
	const isAdmin = await isAdminEmail(c.env, email);
	if (!isAdmin && (await registry.mailboxesFor(email, false)).length === 0) {
		throw new HttpError(400, `${email} can't open any mailbox`);
	}
	const mailboxIds = [...new Set(body.mailboxIds)];
	for (const id of mailboxIds) {
		if (!(await registry.getMailbox(id))) throw new HttpError(400, `Mailbox ${id} not found`);
	}
	const secret = newTokenSecret();
	const id = crypto.randomUUID();
	const tokenInfo = await registry.createApiToken({
		id,
		name: body.name,
		email,
		scopes: [...new Set(body.scopes)],
		mailboxIds,
		secretHash: await hashTokenSecret(secret),
		createdBy: c.get("identity").email,
		expiresAt: body.expiresInDays ? Date.now() + body.expiresInDays * 86_400_000 : null,
	});
	await audit(c, "token.created", tokenInfo.id, { email: tokenInfo.email, name: tokenInfo.name, scopes: tokenInfo.scopes });
	return c.json<CreateApiTokenResponse>({ token: `${TOKEN_PREFIX}${id}_${secret}`, tokenInfo }, 201);
});

api.delete("/tokens/:id", async (c) => {
	await requireTokenAdmin(c);
	const id = c.req.param("id");
	const registry = getRegistry(c.env);
	// Read the scope before the row is marked revoked, so its live sockets can be closed now.
	const token = await registry.getApiToken(id);
	const revoked = await registry.revokeApiToken(id);
	if (!revoked) throw new HttpError(404, "Token not found or already revoked");
	if (token) {
		const mailboxIds = token.mailboxIds.length ? token.mailboxIds : (await registry.listMailboxes()).map((mailbox) => mailbox.id);
		await Promise.allSettled(mailboxIds.map((mailboxId) => getMailbox(c.env, mailboxId).revokeTokenSockets(id)));
	}
	await audit(c, "token.revoked", id);
	return c.body(null, 204);
});

// ---- Webhooks and the live event stream ---------------------------------------

api.route("/webhooks", webhookRoutes);
api.route("/events", eventRoutes);

// ---- Extensions (each user's own; off until they turn them on) ------------------

api.route("/extensions", extensionRoutes);

// ---- Notifications (each user's own browsers) ---------------------------------------

api.route("/push", pushRoutes);

// ---- Per-mailbox routes ---------------------------------------------------

const mailbox = new Hono<AppEnv>();
mailbox.use("*", async (c, next) => {
	const identity = c.get("identity");
	const mailboxId = c.req.param("mailboxId")!;
	// A token restricted to some mailboxes gets 404 elsewhere, so IDs can't be probed.
	if (!canUseMailbox(identity, mailboxId)) throw new HttpError(404, "Mailbox not found");
	const role = await getRegistry(c.env).roleFor(mailboxId, identity.email, await isAdminForMailboxes(c.env, identity));
	// 404 rather than 403, so mailbox IDs can't be probed.
	if (!role) throw new HttpError(404, "Mailbox not found");
	c.set("role", role);
	// Read-only delegates may read, search and use the (read-only) AI assistant, nothing else.
	const changes = c.req.method !== "GET" && c.req.method !== "HEAD";
	const ai = /^\/api\/mailboxes\/[^/]+\/ai\//.test(c.req.path);
	if (role === "viewer" && changes && !ai) throw new HttpError(403, "This mailbox is read-only for you");
	await next();
});

const mailboxStub = (c: Context<AppEnv>) => getMailbox(c.env, c.req.param("mailboxId")!);

/** The public origin recipients fetch tracking pixels from. */
function publicOrigin(c: Context<AppEnv>): string {
	let url: URL;
	try {
		url = new URL(c.env.APP_ORIGIN?.trim() || c.req.url);
	} catch {
		throw new HttpError(400, "APP_ORIGIN isn't a valid URL");
	}
	const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
	if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
		throw new HttpError(400, "APP_ORIGIN must use https://");
	}
	return url.origin;
}

mailbox.get("/labels", async (c) => c.json(await mailboxStub(c).listLabels()));

mailbox.post("/labels", async (c) => {
	const { name, color } = await parseBody(c.req.raw, CreateLabelBody);
	const created = unwrap(await mailboxStub(c).createLabel(name, color));
	await audit(c, "label.created", created.id, { mailboxId: c.req.param("mailboxId"), name: created.name, color: created.color });
	return c.json<Label>(created, 201);
});
mailbox.patch("/labels/:labelId", async (c) => {
	const patch = await parseBody(c.req.raw, UpdateLabelBody);
	unwrap(await mailboxStub(c).updateLabel(c.req.param("labelId"), patch));
	await audit(c, "label.updated", c.req.param("labelId"), { mailboxId: c.req.param("mailboxId"), ...patch });
	return c.body(null, 204);
});
mailbox.delete("/labels/:labelId", async (c) => {
	unwrap(await mailboxStub(c).deleteLabel(c.req.param("labelId")));
	await audit(c, "label.deleted", c.req.param("labelId"), { mailboxId: c.req.param("mailboxId") });
	return c.body(null, 204);
});

mailbox.post("/threads/modify", async (c) => {
	const body = await parseBody(c.req.raw, ModifyThreadsBody);
	const stub = mailboxStub(c);
	const result =
		"labelId" in body
			? await stub.modifyThreadsByLabel(body.labelId, body.addLabelIds, body.removeLabelIds)
			: await stub.modifyThreads(body.threadIds, body.addLabelIds, body.removeLabelIds);
	return c.json<ModifyResult>(unwrap(result));
});
mailbox.post("/messages/modify", async (c) => {
	const { changes } = await parseBody(c.req.raw, ModifyMessagesBody);
	return c.json<ModifyResult>(unwrap(await mailboxStub(c).modifyMessages(changes)));
});
mailbox.post("/threads/delete", async (c) => {
	const body = await parseBody(c.req.raw, DeleteThreadsBody);
	const stub = mailboxStub(c);
	const result = "labelId" in body ? await stub.emptyLabel(body.labelId) : await stub.deleteThreads(body.threadIds);
	return c.json(unwrap(result));
});

mailbox.get("/threads", async (c) => {
	const q = ListThreadsQuery.safeParse(c.req.query());
	if (!q.success) throw new HttpError(400, q.error.issues.map((i) => i.message).join("; "));
	const { label, q: query, tz, cursor, limit } = q.data;
	if (query !== undefined) {
		return c.json<ThreadPage>(
			unwrap(
				await mailboxStub(c).search({
					query,
					cursor,
					limit,
					tzOffsetMinutes: tz,
					viewer: c.get("identity").email,
				}),
			),
		);
	}
	return c.json<ThreadPage>(await mailboxStub(c).listThreads({ labelId: label, cursor, limit, viewer: c.get("identity").email }));
});

mailbox.get("/threads/:threadId", async (c) => {
	const before = c.req.query("before");
	if (before !== undefined && (before.length > 200 || !/^\d+_\d+_.+$/.test(before))) {
		throw new HttpError(400, "Invalid earlier-page cursor");
	}
	const thread = await mailboxStub(c).getThread(c.req.param("threadId"), before);
	if (!thread) throw new HttpError(404, "Thread not found");
	// Internal notes belong to the people who work in the mailbox, not a read-only delegate.
	return c.json<ThreadDetail>(c.get("role") === "viewer" ? { ...thread, notes: [] } : thread);
});

// ---- Team triage -----------------------------------------------------------

/** Who can work in this mailbox, for the assignment menu. Any role may read it. */
mailbox.get("/members", async (c) => c.json(await getRegistry(c.env).listMembers(c.req.param("mailboxId")!)));

/** Owners and administrators manage a mailbox's members. */
async function requireMailboxOwner(c: Context<AppEnv>): Promise<void> {
	if (c.get("role") === "owner") return;
	if (await isAdminRequest(c.env, c.get("identity"))) return;
	throw new HttpError(403, "Only an owner or an administrator can manage members");
}

/** Refuses to leave a mailbox with no owner through this route. */
async function assertKeepsAnOwner(c: Context<AppEnv>, mailboxId: string, email: string, nextRole?: "owner" | "member" | "viewer"): Promise<void> {
	const members = await getRegistry(c.env).listMembers(mailboxId);
	const owners = members.filter((member) => member.role === "owner");
	if (nextRole === "owner" || owners.length !== 1) return;
	if (owners[0]!.userEmail === normalizeAddress(email)) {
		throw new HttpError(409, "A mailbox needs at least one owner. Make somebody else an owner first.");
	}
}

mailbox.put("/members/:email", async (c) => {
	await requireMailboxOwner(c);
	const mailboxId = c.req.param("mailboxId")!;
	const email = normalizeAddress(c.req.param("email"));
	if (!isValidAddress(email)) throw new HttpError(400, "Invalid email address");
	const { role } = await parseBody(c.req.raw, MailboxMemberBody);
	await assertKeepsAnOwner(c, mailboxId, email, role);
	const saved = unwrap(await getRegistry(c.env).setMember(mailboxId, email, role));
	if (role === "viewer") {
		await getMailbox(c.env, mailboxId).clearAssignments(saved.userEmail);
		await getMailbox(c.env, mailboxId).clearFilterAssignments(saved.userEmail);
	}
	await audit(c, "member.added", mailboxId, { email: saved.userEmail, role: saved.role });
	return c.json(saved);
});

mailbox.delete("/members/:email", async (c) => {
	await requireMailboxOwner(c);
	const mailboxId = c.req.param("mailboxId")!;
	const email = normalizeAddress(c.req.param("email"));
	await assertKeepsAnOwner(c, mailboxId, email);
	unwrap(await getRegistry(c.env).removeMember(mailboxId, email));
	await getMailbox(c.env, mailboxId).clearAssignments(email);
	await getMailbox(c.env, mailboxId).clearFilterAssignments(email);
	await getMailbox(c.env, mailboxId).cancelQueuedSends(email);
	await getMailbox(c.env, mailboxId).revokeSockets(email);
	await audit(c, "member.removed", mailboxId, { email });
	return c.body(null, 204);
});

mailbox.post("/threads/:threadId/assign", async (c) => {
	const { to } = await parseBody(c.req.raw, AssignThreadBody);
	const mailboxId = c.req.param("mailboxId")!;
	const identity = c.get("identity");
	const assignee = to === null ? null : normalizeAddress(to);
	if (assignee !== null) {
		// The current person may always take work, even when they reach the mailbox
		// as an administrator rather than through a membership row.
		if (assignee !== normalizeAddress(identity.email)) {
			const member = (await getRegistry(c.env).listMembers(mailboxId)).find((m) => m.userEmail === assignee);
			if (!member) throw new HttpError(400, `${assignee} can't open this mailbox`);
			if (member.role === "viewer") throw new HttpError(400, "A read-only viewer can't be assigned conversations");
		}
	}
	const result = unwrap(await mailboxStub(c).assignThread(c.req.param("threadId"), assignee, identity.email));
	await audit(c, "thread.assigned", c.req.param("threadId"), { mailboxId, to: assignee });
	return c.json<AssignThreadResult>(result);
});

mailbox.post("/threads/:threadId/notes", async (c) => {
	const { body, mentions } = await parseBody(c.req.raw, ThreadNoteBody);
	const mailboxId = c.req.param("mailboxId")!;
	const me = normalizeAddress(c.get("identity").email);
	const named = [...new Set(mentions.map((address) => normalizeAddress(address)))];
	if (named.length) {
		const roles = new Map((await getRegistry(c.env).listMembers(mailboxId)).map((member) => [member.userEmail, member.role]));
		for (const email of named) {
			if (email === me) continue;
			if (await isAdminEmail(c.env, email)) continue;
			const role = roles.get(email);
			if (!role) throw new HttpError(400, `${email} can't open this mailbox`);
			if (role === "viewer") throw new HttpError(400, `${email} is a read-only viewer and can't see notes`);
		}
	}
	const note = unwrap(await mailboxStub(c).addThreadNote(c.req.param("threadId"), me, body, named));
	return c.json<ThreadNote>(note, 201);
});

mailbox.delete("/threads/:threadId/notes/:noteId", async (c) => {
	const role = c.get("role");
	unwrap(
		await mailboxStub(c).deleteThreadNote(
			c.req.param("threadId"),
			c.req.param("noteId"),
			c.get("identity").email,
			role === "owner",
		),
	);
	return c.body(null, 204);
});

mailbox.get("/messages/:messageId/attachments/:attachmentId", async (c) => {
	const meta = await mailboxStub(c).getAttachment(c.req.param("messageId"), c.req.param("attachmentId"));
	const object = meta && (await c.env.BUCKET.get(meta.r2Key));
	if (!meta || !object) throw new HttpError(404, "Attachment not found");
	// Only images may render in the page (for inline cid: images); everything else downloads.
	const inlineImage = c.req.query("inline") === "1" && SAFE_INLINE_TYPES.has(meta.mimeType);
	// `preview=1` lets the attachment viewer show images, PDFs and text without downloading first.
	const preview = c.req.query("preview") === "1" ? previewType(meta.mimeType) : null;
	const inline = inlineImage || preview !== null;
	// Rendering an inline image or a preview is not a download; a real save is.
	if (!inline) {
		await audit(c, "mail.downloaded", c.req.param("messageId"), {
			mailboxId: c.req.param("mailboxId"),
			kind: "attachment",
			filename: meta.filename,
		});
		await mailboxStub(c).recordAttachmentDownloaded(c.req.param("messageId"));
	}
	return new Response(object.body, {
		headers: {
			// The attachment preview loads PDFs in a same-origin iframe.
			"X-Frame-Options": "SAMEORIGIN",
			"Content-Type": inline ? (preview ?? meta.mimeType) : "application/octet-stream",
			"Content-Length": String(object.size),
			"Content-Disposition": contentDisposition(inline ? "inline" : "attachment", meta.filename),
			...UNTRUSTED_CONTENT_HEADERS,
		},
	});
});

/** Every attachment of a message, as one ZIP (download all). */
mailbox.get("/messages/:messageId/attachments.zip", async (c) => {
	await heavy(c);
	const attachments = await mailboxStub(c).listAttachments(c.req.param("messageId"));
	if (!attachments.length) throw new HttpError(404, "No attachments");
	await audit(c, "mail.downloaded", c.req.param("messageId"), {
		mailboxId: c.req.param("mailboxId"),
		kind: "attachments",
		count: attachments.length,
	});
	await mailboxStub(c).recordAttachmentDownloaded(c.req.param("messageId"));
	const names = uniqueNames(attachments.map((a) => zipSafeName(a.filename)));
	const entries: ZipEntry[] = [];
	for (let i = 0; i < attachments.length; i++) {
		const object = await c.env.BUCKET.get(attachments[i]!.r2Key);
		if (!object) continue;
		entries.push({ name: names[i]!, data: new Uint8Array(await object.arrayBuffer()) });
	}
	if (!entries.length) throw new HttpError(404, "No attachments");
	return new Response(createZip(entries).buffer as ArrayBuffer, {
		headers: {
			...UNTRUSTED_CONTENT_HEADERS,
			"Content-Type": "application/zip",
			"Content-Disposition": contentDisposition("attachment", "attachments.zip"),
			"Cache-Control": "no-store",
		},
	});
});

mailbox.get("/messages/:messageId/raw", async (c) => {
	const key = await mailboxStub(c).getRawKey(c.req.param("messageId"));
	const object = key && (await c.env.BUCKET.get(key));
	if (!object) throw new HttpError(404, "Message not found");
	await audit(c, "mail.downloaded", c.req.param("messageId"), { mailboxId: c.req.param("mailboxId"), kind: "raw" });
	return new Response(object.body, {
		headers: { "Content-Type": "text/plain; charset=utf-8", ...UNTRUSTED_CONTENT_HEADERS },
	});
});

// One message as a .eml download. Sent mail has no raw copy, so it's rebuilt like the mbox export.
mailbox.get("/messages/:messageId/eml", async (c) => {
	await heavy(c);
	const item = await mailboxStub(c).exportMessage(c.req.param("messageId"));
	if (!item) throw new HttpError(404, "Message not found");
	await audit(c, "mail.downloaded", c.req.param("messageId"), {
		mailboxId: c.req.param("mailboxId"),
		kind: "eml",
		filename: exportFilename(item),
	});
	return new Response(await exportMessageBytes(c.env.BUCKET, item), {
		headers: {
			"Content-Type": "message/rfc822",
			"Content-Disposition": contentDisposition("attachment", exportFilename(item)),
			"X-Content-Type-Options": "nosniff",
			"Content-Security-Policy": "sandbox; default-src 'none'",
			"Cache-Control": "no-store",
		},
	});
});

// The delivery ledger for one message: its status and every event, oldest first.
mailbox.get("/messages/:messageId/delivery", async (c) => {
	const delivery = await mailboxStub(c).getDelivery(c.req.param("messageId"));
	if (!delivery) throw new HttpError(404, "Message not found");
	return c.json<MessageDelivery>(delivery);
});

// ---- Organising: snooze, contacts, filters ----------------------------------

mailbox.post("/threads/snooze", async (c) => {
	const { threadIds, until } = await parseBody(c.req.raw, SnoozeBody);
	return c.json(unwrap(await mailboxStub(c).snoozeThreads(threadIds, until)));
});
mailbox.post("/threads/unsnooze", async (c) => {
	const { threadIds } = await parseBody(c.req.raw, ThreadIdsBody);
	return c.json(unwrap(await mailboxStub(c).unsnoozeThreads(threadIds)));
});

mailbox.get("/contacts", async (c) => {
	const q = ContactsQuery.safeParse(c.req.query());
	if (!q.success) throw new HttpError(400, q.error.issues.map((i) => i.message).join("; "));
	const entry = await getRegistry(c.env).getMailbox(c.req.param("mailboxId")!);
	return c.json<Contact[]>(await mailboxStub(c).listContacts(q.data.q, q.data.limit, entry ? [entry.address] : []));
});

// ---- Spam: suspicious senders -----------------------------------------------

mailbox.get("/blocked-senders", async (c) => c.json(await mailboxStub(c).listBlockedSenders()));
mailbox.post("/blocked-senders", async (c) => {
	const { value } = await parseBody(c.req.raw, BlockSenderBody);
	return c.json(unwrap(await mailboxStub(c).blockSender(value)), 201);
});
mailbox.delete("/blocked-senders/:blockedId", async (c) => {
	unwrap(await mailboxStub(c).unblockSender(c.req.param("blockedId")));
	return c.body(null, 204);
});

// ---- Screener: first-contact mail -------------------------------------------

mailbox.get("/screener", async (c) => c.json<ScreenerSender[]>(await mailboxStub(c).listScreener()));
mailbox.get("/screener/:sender", async (c) => {
	return c.json(await mailboxStub(c).getScreenerThreads(c.req.param("sender")));
});
mailbox.post("/screener/:sender", async (c) => {
	const { action } = await parseBody(c.req.raw, ScreenerActionBody);
	return c.json<ScreenerActionResult>(unwrap(await mailboxStub(c).screenerAction(c.req.param("sender"), action)));
});

// ---- Address book ----------------------------------------------------------------

mailbox.get("/address-book", async (c) => {
	const q = AddressBookQuery.safeParse(c.req.query());
	if (!q.success) throw new HttpError(400, q.error.issues.map((i) => i.message).join("; "));
	return c.json<SavedContact[]>(await mailboxStub(c).listSavedContacts(q.data.q));
});
mailbox.post("/address-book", async (c) => {
	return c.json<SavedContact>(unwrap(await mailboxStub(c).createSavedContact(await parseBody(c.req.raw, SavedContactBody))), 201);
});
mailbox.put("/address-book/:contactId", async (c) => {
	const body = await parseBody(c.req.raw, SavedContactBody);
	return c.json<SavedContact>(unwrap(await mailboxStub(c).updateSavedContact(c.req.param("contactId"), body)));
});
mailbox.delete("/address-book/:contactId", async (c) => {
	unwrap(await mailboxStub(c).deleteSavedContacts([c.req.param("contactId")]));
	return c.body(null, 204);
});
mailbox.post("/address-book/delete", async (c) => {
	const { contactIds } = await parseBody(c.req.raw, DeleteContactsBody);
	return c.json(unwrap(await mailboxStub(c).deleteSavedContacts(contactIds)));
});
mailbox.post("/address-book/import", async (c) => {
	await heavy(c);
	const { vcf } = await parseBody(c.req.raw, ImportContactsBody);
	const cards = parseVCards(vcf);
	if (!cards.length) throw new HttpError(400, "No contacts found. Choose a .vcf (vCard) file.");
	return c.json<ImportContactsResult>(await mailboxStub(c).importContacts(cards));
});
mailbox.get("/address-book.vcf", async (c) => {
	const entry = await getRegistry(c.env).getMailbox(c.req.param("mailboxId")!);
	const name = `${(entry?.address ?? "mailbox").replace(/[^a-z0-9@._-]/gi, "_")}-contacts.vcf`;
	const stub = mailboxStub(c);
	const contacts = await stub.listSavedContacts();
	const groupNames = await stub.contactGroupNames();
	return new Response(
		toVCards(
			contacts.map((contact) => ({
				...contact,
				groups: [...new Set(contact.emails.flatMap((address) => groupNames[address] ?? []))],
			})),
		),
		{
			headers: {
				"Content-Type": "text/vcard; charset=utf-8",
				"Content-Disposition": contentDisposition("attachment", name),
				"Cache-Control": "no-store",
			},
		},
	);
});
mailbox.get("/address-book/groups", async (c) => {
	const q = ContactGroupsQuery.safeParse(c.req.query());
	if (!q.success) throw new HttpError(400, q.error.issues.map((i) => i.message).join("; "));
	return c.json<ContactGroupSummary[]>(await mailboxStub(c).listContactGroups(q.data.q, q.data.limit));
});
mailbox.get("/address-book/groups/:groupId", async (c) => {
	const group = await mailboxStub(c).getContactGroup(c.req.param("groupId"));
	if (!group) throw new HttpError(404, "Group not found");
	return c.json<ContactGroup>(group);
});
mailbox.post("/address-book/groups", async (c) => {
	return c.json<ContactGroup>(unwrap(await mailboxStub(c).createContactGroup(await parseBody(c.req.raw, ContactGroupBody))), 201);
});
mailbox.put("/address-book/groups/:groupId", async (c) => {
	const body = await parseBody(c.req.raw, ContactGroupBody);
	return c.json<ContactGroup>(unwrap(await mailboxStub(c).updateContactGroup(c.req.param("groupId"), body)));
});
mailbox.delete("/address-book/groups/:groupId", async (c) => {
	unwrap(await mailboxStub(c).deleteContactGroup(c.req.param("groupId")));
	return c.body(null, 204);
});
mailbox.get("/mail-merges", async (c) => c.json<MailMergeSummary[]>(await mailboxStub(c).listMailMerges()));
mailbox.get("/mail-merges/:mergeId", async (c) => {
	const merge = await mailboxStub(c).getMailMerge(c.req.param("mergeId"));
	if (!merge) throw new HttpError(404, "Mail merge not found");
	return c.json<MailMerge>(merge);
});
mailbox.post("/mail-merges", async (c) => {
	await heavy(c);
	const request = await parseBody(c.req.raw, MailMergeBody);
	const mailboxId = c.req.param("mailboxId")!;
	const entry = await getRegistry(c.env).getMailbox(mailboxId);
	if (!entry) throw new HttpError(404, "Mailbox not found");
	const sender = { name: entry.displayName, address: entry.address };
	const result = unwrap(await mailboxStub(c).createMailMerge({ sender, actor: c.get("identity").email, request }));
	return c.json<MailMerge>(result, 201);
});
mailbox.post("/mail-merges/:mergeId/cancel", async (c) => {
	return c.json<MailMerge>(unwrap(await mailboxStub(c).cancelMailMerge(c.req.param("mergeId"))));
});
mailbox.get("/address-book/other", async (c) => {
	const q = OtherContactsQuery.safeParse(c.req.query());
	if (!q.success) throw new HttpError(400, q.error.issues.map((i) => i.message).join("; "));
	const entry = await getRegistry(c.env).getMailbox(c.req.param("mailboxId")!);
	return c.json<OtherContact[]>(await mailboxStub(c).listOtherContacts(q.data.q, q.data.limit, entry ? [entry.address] : []));
});

mailbox.get("/filters", async (c) => c.json<MailFilter[]>(await mailboxStub(c).listFilters()));
mailbox.post("/filters/preview", async (c) => {
	const { query } = await parseBody(c.req.raw, FilterPreviewBody);
	return c.json<FilterPreview>(unwrap(await mailboxStub(c).previewFilter(query)));
});
/** Routing mail to somebody is only meaningful for a person who can work in the mailbox. */
async function checkFilterAssignee(c: Context<AppEnv>, actions: FilterActions): Promise<void> {
	if (!actions.assignTo) return;
	const mailboxId = c.req.param("mailboxId")!;
	const me = normalizeAddress(c.get("identity").email);
	const assignee = normalizeAddress(actions.assignTo);
	if (assignee !== me) {
		const member = (await getRegistry(c.env).listMembers(mailboxId)).find((m) => m.userEmail === assignee);
		if (!member) throw new HttpError(400, `${assignee} can't open this mailbox`);
		if (member.role === "viewer") throw new HttpError(400, "A read-only viewer can't be assigned conversations");
	}
	actions.assignTo = assignee;
}

/**
 * Sending a copy of incoming mail to an outside address is an egress decision,
 * not ordinary organisation: keep it behind the mailbox-settings scope.
 */
function checkFilterForwarding(c: Context<AppEnv>, actions?: FilterActions): void {
	if (!actions?.forwardTo) return;
	if (!hasScope(c.get("identity"), "mailboxes:manage")) {
		throw new HttpError(403, "Forwarding mail out of the mailbox needs the mailboxes:manage scope");
	}
}

mailbox.post("/filters", async (c) => {
	const { query, actions, applyToExisting } = await parseBody(c.req.raw, FilterBody);
	const mailboxId = c.req.param("mailboxId")!;
	await checkFilterAssignee(c, actions);
	checkFilterForwarding(c, actions);
	const result = unwrap(
		await mailboxStub(c).createFilter(query, actions, applyToExisting, c.get("identity").email),
	);
	await audit(c, "filter.created", result.filter.id, {
		mailboxId,
		query: result.filter.query.slice(0, 300),
		assignedTo: result.filter.actions.assignTo,
		applied: result.applied,
	});
	return c.json(result, 201);
});
mailbox.patch("/filters/:filterId", async (c) => {
	const body = await parseBody(c.req.raw, UpdateFilterBody);
	const mailboxId = c.req.param("mailboxId")!;
	if (body.actions) {
		await checkFilterAssignee(c, body.actions);
		checkFilterForwarding(c, body.actions);
	}
	const filter = unwrap(
		await mailboxStub(c).updateFilter(c.req.param("filterId"), body, c.get("identity").email),
	);
	await audit(c, "filter.updated", filter.id, {
		mailboxId,
		changed: Object.keys(body),
		query: filter.query.slice(0, 300),
		enabled: filter.enabled,
	});
	return c.json<MailFilter>(filter);
});
mailbox.post("/filters/reorder", async (c) => {
	const { ids } = await parseBody(c.req.raw, ReorderFiltersBody);
	const mailboxId = c.req.param("mailboxId")!;
	const filters = unwrap(await mailboxStub(c).reorderFilters(ids));
	await audit(c, "filter.reordered", mailboxId, { mailboxId, order: ids });
	return c.json<MailFilter[]>(filters);
});
mailbox.delete("/filters/:filterId", async (c) => {
	unwrap(await mailboxStub(c).deleteFilter(c.req.param("filterId")));
	await audit(c, "filter.deleted", c.req.param("filterId"), { mailboxId: c.req.param("mailboxId") });
	return c.body(null, 204);
});

// ---- Writing: drafts, attachments, sending ---------------------------------

mailbox.get("/settings", async (c) => c.json<MailboxSettings>(await mailboxStub(c).getSettings(c.get("identity").email)));
mailbox.get("/usage", async (c) => {
	const mailboxId = c.req.param("mailboxId")!;
	const usage = await mailboxStub(c).usage();
	const snapshots = (await getRegistry(c.env).listMailboxBackups(mailboxId)).filter((backup) => backup.status === "done");
	return c.json<MailboxUsage>({
		...usage,
		snapshotCount: snapshots.length,
		snapshotBytes: snapshots.reduce((total, backup) => total + backup.sizeBytes, 0),
	});
});

// Local analytics for a range of days, bucketed in the caller's time offset.
mailbox.get("/analytics", async (c) => {
	const query = AnalyticsQuery.safeParse(c.req.query());
	if (!query.success) throw new HttpError(400, query.error.issues.map((i) => i.message).join("; "));
	return c.json<AnalyticsResponse>(
		await mailboxStub(c).analytics({ days: query.data.days, tzOffsetMinutes: query.data.tz }),
	);
});

// ---- Importing old mail -------------------------------------------------------

/** Import jobs for this mailbox, newest first, with their progress. */
mailbox.get("/imports", async (c) => c.json<ImportJob[]>(await mailboxStub(c).listImports()));

mailbox.get("/imports/:importId", async (c) => {
	const job = await mailboxStub(c).getImport(c.req.param("importId"));
	if (!job) throw new HttpError(404, "Import not found");
	return c.json<ImportJob>(job);
});

// Start an upload: a job row plus an R2 multipart upload. The file arrives in parts, never whole.
mailbox.post("/imports", async (c) => {
	await heavy(c);
	const body = await parseBody(c.req.raw, CreateImportBody);
	if (body.size > IMPORT_LIMITS.maxBytes) throw new HttpError(413, "Import files can be at most 2 GB");
	if (body.kind === "zip" && body.size > IMPORT_LIMITS.zipBytes) {
		throw new HttpError(413, "ZIP files can be at most 100 MB. Import the .eml files one by one instead.");
	}
	const { job, uploadId } = await mailboxStub(c).createImport(body);
	await audit(c, "import.created", job.id, { mailboxId: c.req.param("mailboxId"), kind: body.kind, filename: body.filename, size: body.size });
	return c.json<CreateImportResponse>({ importId: job.id, uploadId, partSize: IMPORT_LIMITS.partSize }, 201);
});

// One part of the file, as raw bytes. R2 accepts at most 10 MB and 10,000 parts.
mailbox.put("/imports/:importId/parts/:partNumber", async (c) => {
	const partNumber = Number(c.req.param("partNumber"));
	if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > IMPORT_LIMITS.maxParts) {
		throw new HttpError(400, `Part numbers are 1 to ${IMPORT_LIMITS.maxParts}`);
	}
	const declared = Number(c.req.header("content-length") ?? NaN);
	if (declared > IMPORT_LIMITS.maxPartBytes) throw new HttpError(413, "Each part can be at most 10 MB");
	const upload = await mailboxStub(c).getImportUpload(c.req.param("importId"));
	if (!upload) throw new HttpError(404, "Import not found");
	if (upload.job.status !== "uploading" || !upload.uploadId) throw new HttpError(409, "This upload is already finished");
	const bytes = new Uint8Array(await c.req.arrayBuffer());
	if (bytes.byteLength > IMPORT_LIMITS.maxPartBytes) throw new HttpError(413, "Each part can be at most 10 MB");
	try {
		const part = await c.env.BUCKET.resumeMultipartUpload(upload.r2Key, upload.uploadId).uploadPart(partNumber, bytes);
		return c.json<ImportPartResponse>({ etag: part.etag });
	} catch (err) {
		console.warn("Import part upload failed", String(err));
		throw new HttpError(400, "Couldn't upload that part. Start the import again.");
	}
});

mailbox.post("/imports/:importId/complete", async (c) => {
	const body = await parseBody(c.req.raw, CompleteImportBody);
	const stub = mailboxStub(c);
	const upload = await stub.getImportUpload(c.req.param("importId"));
	if (!upload) throw new HttpError(404, "Import not found");
	if (upload.job.status !== "uploading" || !upload.uploadId) throw new HttpError(409, "This upload is already finished");
	try {
		const parts = [...body.parts].sort((a, b) => a.partNumber - b.partNumber);
		await c.env.BUCKET.resumeMultipartUpload(upload.r2Key, upload.uploadId).complete(parts);
	} catch (err) {
		console.warn("Import completion failed", String(err));
		await c.env.BUCKET.delete(upload.r2Key).catch(() => {});
		await stub.cancelImport(upload.job.id);
		throw new HttpError(400, "Couldn't finish the upload. Start the import again.");
	}
	const job = unwrap(await stub.completeImport(upload.job.id));
	await audit(c, "import.started", job.id, { mailboxId: c.req.param("mailboxId"), kind: job.kind, filename: job.filename });
	return c.json<ImportJob>(job);
});

mailbox.post("/imports/:importId/pause", async (c) => c.json<ImportJob>(unwrap(await mailboxStub(c).pauseImport(c.req.param("importId")))));

mailbox.post("/imports/:importId/resume", async (c) => c.json<ImportJob>(unwrap(await mailboxStub(c).resumeImport(c.req.param("importId")))));

mailbox.post("/imports/:importId/cancel", async (c) => {
	const job = unwrap(await mailboxStub(c).cancelImport(c.req.param("importId")));
	await audit(c, "import.cancelled", job.id, { mailboxId: c.req.param("mailboxId") });
	return c.json<ImportJob>(job);
});

// Everything in the mailbox, or the chosen conversations, as one mbox file
// (Thunderbird, Apple Mail, Gmail import tools…).
mailbox.get("/export.mbox", async (c) => {
	await heavy(c);
	const entry = await getRegistry(c.env).getMailbox(c.req.param("mailboxId")!);
	const threadIds = exportThreadIds(c);
	const stub = mailboxStub(c);
	const source = threadIds ? { exportPage: (cursor: number, limit?: number) => stub.exportPage(cursor, limit, threadIds) } : stub;
	const base = (entry?.address ?? "mailbox").replace(/[^a-z0-9@._-]/gi, "_");
	const name = `${base}${threadIds ? "-selected" : ""}-${new Date().toISOString().slice(0, 10)}.mbox`;
	await audit(c, "mail.exported", c.req.param("mailboxId")!, { format: "mbox", threads: threadIds?.length ?? null });
	return new Response(exportMbox(c.env.BUCKET, source), {
		headers: {
			"Content-Type": "application/mbox",
			"Content-Disposition": contentDisposition("attachment", name),
			"Cache-Control": "no-store",
		},
	});
});

// The chosen conversations as a ZIP of .eml files (one file per message).
mailbox.get("/export.zip", async (c) => {
	await heavy(c);
	const threadIds = exportThreadIds(c);
	if (!threadIds) throw new HttpError(400, "Choose at least one conversation to export");
	const entry = await getRegistry(c.env).getMailbox(c.req.param("mailboxId")!);
	const stub = mailboxStub(c);
	const base = (entry?.address ?? "mailbox").replace(/[^a-z0-9@._-]/gi, "_");
	const name = `${base}-selected-${new Date().toISOString().slice(0, 10)}.zip`;
	await audit(c, "mail.exported", c.req.param("mailboxId")!, { format: "zip", threads: threadIds.length });
	return new Response(exportEmlZip(c.env.BUCKET, { exportPage: (cursor, limit) => stub.exportPage(cursor, limit, threadIds) }), {
		headers: {
			"Content-Type": "application/zip",
			"Content-Disposition": contentDisposition("attachment", name),
			"Cache-Control": "no-store",
		},
	});
});
mailbox.patch("/settings", async (c) => {
	const stub = mailboxStub(c);
	const identity = c.get("identity").email;
	const before = await stub.getSettings(identity);
	const patch = await parseBody(c.req.raw, SettingsBody);
	const mailboxId = c.req.param("mailboxId")!;
	// Alias identities and the default From are keyed by address, so normalise
	// them and refuse addresses this mailbox doesn't actually own.
	if (patch.aliasIdentities) {
		const entry = await getRegistry(c.env).getMailbox(mailboxId);
		const aliases = new Set(entry?.aliases ?? []);
		const identities: NonNullable<typeof patch.aliasIdentities> = {};
		for (const [address, identity] of Object.entries(patch.aliasIdentities)) {
			const normalized = normalizeAddress(address);
			if (!aliases.has(normalized)) throw new HttpError(400, `${normalized} is not an alias of this mailbox`);
			identities[normalized] = identity;
		}
		patch.aliasIdentities = identities;
	}
	if (patch.defaultFrom) {
		const entry = await getRegistry(c.env).getMailbox(mailboxId);
		const normalized = normalizeAddress(patch.defaultFrom);
		if (normalized !== entry?.address && !entry?.aliases.includes(normalized)) {
			throw new HttpError(400, "New messages can only start from this mailbox or one of its aliases");
		}
		patch.defaultFrom = normalized;
	}
	const { signature, defaultFrom, aliasIdentities, ...mailboxPatch } = patch;
	const hasIdentity = signature !== undefined || defaultFrom !== undefined || aliasIdentities !== undefined;
	if (Object.keys(mailboxPatch).length) await stub.updateSettings(mailboxPatch);
	const after = hasIdentity
		? await stub.updateUserIdentity(identity, { signature, defaultFrom, aliasIdentities })
		: await stub.getSettings(identity);
	const changed = Object.keys(patch).filter((key) => JSON.stringify(before[key as keyof MailboxSettings]) !== JSON.stringify(after[key as keyof MailboxSettings]));
	if (changed.length) await audit(c, "mailbox.settings", mailboxId, { changed, personal: hasIdentity });
	return c.json<MailboxSettings>(after);
});

mailbox.post("/retention/preview", async (c) => {
	const policy = await parseBody(c.req.raw, RetentionPolicyBody);
	return c.json<RetentionPreview>(await mailboxStub(c).previewRetention(policy));
});
mailbox.post("/retention/run", async (c) => {
	const result = await mailboxStub(c).runRetention(true);
	await audit(c, "mailbox.retention", c.req.param("mailboxId")!, {
		archived: result.archived,
		trashed: result.trashed,
		more: result.more,
	});
	return c.json<RetentionRunResult>(result);
});

// ---- Agent send approvals ---------------------------------------------------

/** The public origin for a tracked send, when this person has tracking on. */
async function trackingOriginFor(c: Context<AppEnv>, trackOpens: boolean): Promise<string | null> {
	if (!trackOpens) return null;
	const settings = await getTrackingSettings(c.env, c.get("identity").email);
	return settings.enabled && settings.ready ? publicOrigin(c) : null;
}

function requirePerson(c: Context<AppEnv>, action: string): void {
	if (isAgent(c.get("identity"))) throw new HttpError(403, `Only a person can ${action}`);
}

mailbox.get("/approvals", async (c) => {
	const query = ApprovalQuery.safeParse(c.req.query());
	if (!query.success) throw new HttpError(400, query.error.issues.map((i) => i.message).join("; "));
	const stub = mailboxStub(c);
	if (query.data.count) return c.json<ApprovalCount>({ count: await stub.countPendingApprovals() });
	return c.json<ApprovalSummary[]>(await stub.listApprovals({ status: query.data.status, limit: query.data.limit }));
});

mailbox.get("/approvals/:approvalId", async (c) => {
	const approval = await mailboxStub(c).getApproval(c.req.param("approvalId"));
	if (!approval) throw new HttpError(404, "Approval not found");
	return c.json<ApprovalDetail>(approval);
});

mailbox.patch("/approvals/:approvalId", async (c) => {
	// The requesting token must not edit the content a person is reviewing; its
	// own draft route is the way to change a held send.
	requirePerson(c, "edit a send waiting for approval");
	const { binding, ...fields } = await parseBody(c.req.raw, ApprovalEditBody);
	return c.json<ApprovalDetail>(
		unwrap(await mailboxStub(c).updateApprovalDraft(c.req.param("approvalId"), fields, binding)),
	);
});

mailbox.post("/approvals/:approvalId/approve", async (c) => {
	requirePerson(c, "approve a send");
	await heavy(c);
	const body = await parseOptionalBody(c.req.raw, ApprovalDecisionBody);
	const stub = mailboxStub(c);
	const approval = await stub.getApproval(c.req.param("approvalId"));
	if (!approval) throw new HttpError(404, "Approval not found");
	const trackingOrigin = await trackingOriginFor(c, approval.trackOpens);
	return c.json<SendResult>(
		unwrap(
			await stub.approveApproval(approval.id, {
				decidedBy: c.get("identity").email,
				expectedBinding: body?.binding,
				trackingOrigin,
			}),
		),
	);
});

mailbox.post("/approvals/:approvalId/reject", async (c) => {
	requirePerson(c, "reject a send");
	const body = await parseOptionalBody(c.req.raw, ApprovalNoteBody);
	unwrap(await mailboxStub(c).rejectApproval(c.req.param("approvalId"), c.get("identity").email, body?.note ?? null));
	return c.body(null, 204);
});

mailbox.post("/drafts", async (c) => {
	const request = await parseBody(c.req.raw, CreateDraftBody);
	const mailboxId = c.req.param("mailboxId")!;
	const entry = await getRegistry(c.env).getMailbox(mailboxId);
	if (!entry) throw new HttpError(404, "Mailbox not found");
	const sender = { name: entry.displayName, address: entry.address };
	return c.json<DraftDetail>(unwrap(await mailboxStub(c).createDraft({ mailboxId, sender, actor: c.get("identity").email, request })), 201);
});
mailbox.get("/drafts/:draftId", async (c) => {
	const draft = await mailboxStub(c).getDraft(c.req.param("draftId"));
	if (!draft) throw new HttpError(404, "Draft not found");
	return c.json<DraftDetail>(draft);
});
mailbox.put("/drafts/:draftId", async (c) => {
	const { version, ...fields } = await parseBody(c.req.raw, UpdateDraftBody);
	return c.json<DraftDetail>(unwrap(await mailboxStub(c).updateDraft(c.req.param("draftId"), fields, version)));
});
mailbox.delete("/drafts/:draftId", async (c) => {
	unwrap(await mailboxStub(c).discardDraft(c.req.param("draftId")));
	return c.body(null, 204);
});

// The file is the raw request body; its name comes in the query string.
mailbox.post("/drafts/:draftId/attachments", async (c) => {
	await heavy(c);
	const filename = (c.req.query("filename") ?? "").replace(/[\u0000-\u001f/\\]+/g, "_").trim().slice(0, 255);
	if (!filename) throw new HttpError(400, "filename is required");
	const declared = Number(c.req.header("content-length") ?? NaN);
	if (declared > MAX_UPLOAD_BYTES) throw new HttpError(413, "Attachments can be at most 25 MB");
	const body = await c.req.arrayBuffer();
	if (body.byteLength > MAX_UPLOAD_BYTES) throw new HttpError(413, "Attachments can be at most 25 MB");
	const mimeType = /^[\w.+-]+\/[\w.+-]+$/.test(c.req.header("content-type")?.split(";")[0]?.trim() ?? "")
		? c.req.header("content-type")!.split(";")[0]!.trim().toLowerCase()
		: "application/octet-stream";

	const stub = mailboxStub(c);
	const draftId = c.req.param("draftId");
	if (!(await stub.getDraft(draftId))) throw new HttpError(404, "Draft not found");
	const id = crypto.randomUUID();
	const inline = c.req.query("inline") === "1";
	const contentId = inline ? `${crypto.randomUUID()}@cfw` : null;
	const r2Key = messageKeys(c.req.param("mailboxId")!, draftId).attachment(id);
	await c.env.BUCKET.put(r2Key, body, { httpMetadata: { contentType: mimeType } });
	const result = await stub.addDraftAttachment(draftId, {
		id,
		filename,
		mimeType,
		size: body.byteLength,
		contentId,
		disposition: inline ? "inline" : "attachment",
		r2Key,
	});
	if (!result.ok) await c.env.BUCKET.delete(r2Key);
	return c.json(unwrap(result), 201);
});
mailbox.delete("/drafts/:draftId/attachments/:attachmentId", async (c) => {
	unwrap(await mailboxStub(c).removeDraftAttachment(c.req.param("draftId"), c.req.param("attachmentId")));
	return c.body(null, 204);
});

mailbox.post("/drafts/:draftId/send", async (c) => {
	await heavy(c);
	const body = await parseOptionalBody(c.req.raw, SendBody);
	const stub = mailboxStub(c);
	const identity = c.get("identity");
	const draftId = c.req.param("draftId");
	const draft = await stub.getDraft(draftId);
	const trackingOrigin = await trackingOriginFor(c, !!draft?.trackOpens);
	const outcome = await runIdempotent(stub, readIdempotencyKey(c.req.raw), `send:${draftId}`, async () => {
		const result = unwrap(
			await sendDraftAs({
				env: c.env,
				principal: identity,
				mailboxId: c.req.param("mailboxId")!,
				stub,
				draftId,
				at: body?.at,
				trackingOrigin,
			}),
		);
		// A held agent send answers 202 with the approval to watch; a queued or sent one as before.
		return { value: result, status: "approvalId" in result ? 202 : 200 };
	});
	return c.json(outcome.value, outcome.status === 202 ? 202 : 200);
});
mailbox.post("/drafts/:draftId/cancel-send", async (c) => {
	return c.json<DraftDetail>(unwrap(await mailboxStub(c).cancelSend(c.req.param("draftId"))));
});

// Live updates: the mailbox Durable Object accepts the WebSocket and pushes MailboxEvents.
mailbox.get("/events", async (c) => {
	if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") throw new HttpError(426, "Expected a WebSocket upgrade");
	// Name the user and mailbox for the Durable Object, replacing anything the client sent.
	const identity = c.get("identity");
	const headers = new Headers(c.req.raw.headers);
	headers.set(SOCKET_USER_HEADER, normalizeAddress(identity.email));
	headers.set(SOCKET_MAILBOX_HEADER, c.req.param("mailboxId")!);
	if (identity.kind === "token") headers.set(SOCKET_TOKEN_HEADER, identity.tokenId);
	else headers.delete(SOCKET_TOKEN_HEADER);
	return mailboxStub(c).fetch(new Request(c.req.raw, { headers }));
});

mailbox.route("/ai", mailboxAiRoutes);

api.route("/mailboxes/:mailboxId", mailbox);
