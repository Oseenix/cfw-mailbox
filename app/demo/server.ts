import type { UIMessage } from "ai";
import type { AdminJobs, ApprovalStatus, DirectoryUsers, DomainHealth, ImportJob, MailboxBackup, MailboxBackupSettings, Me, UpdateInfo } from "../../shared/api";
import { ADDRESS_BOOK_LIMITS, DEFAULT_MAILBOX_BACKUP_SETTINGS } from "../../shared/api";
import { normalizeAddress } from "../../shared/address";
import {
	EXTENSIONS,
	type CalendarSettings,
	type ExtensionId,
	type ExtensionInfo,
	type FollowUpsSettings,
	type TemplatesSettings,
	type UnsubscribeSettings,
} from "../../shared/extensions";
import * as ai from "./ai";
import { blobToDataUrl } from "./files";
import { parseVCards } from "../../shared/vcard";
import { APP_VERSION } from "../../shared/version";
import { HttpError } from "./store";
import type { DemoWorld } from "./world";

/**
 * The fake backend: answers the same routes as workers/api, from memory.
 * `path` is relative to the API base, e.g. "/mailboxes/abc/threads".
 */

type Handler = (ctx: { params: string[]; url: URL; request: Request; body: () => Promise<any> }) => unknown;

const json = (data: unknown, status = 200) =>
	data === undefined ? new Response(null, { status: 204 }) : new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

export function createDemoServer(world: DemoWorld) {
	const routes: [method: string, pattern: RegExp, handler: Handler, status?: number][] = [];
	const on = (method: string, path: string, handler: Handler, status?: number) =>
		routes.push([method, new RegExp(`^${path.replace(/:\w+/g, "([^/]+)")}$`), handler, status]);
	const mb = (id: string | undefined) => world.mailbox(id!);

	// Demo snapshots and restores (the real ones stream to R2 and import in the
	// background; here a snapshot is finished immediately).
	const demoBackups = new Map<string, MailboxBackup[]>();
	const demoRestores = new Map<string, ImportJob>();
	let demoBackupSettings: MailboxBackupSettings = { ...DEFAULT_MAILBOX_BACKUP_SETTINGS };
	/** Extra registry admins granted in the demo, beside the signed-in admin. */
	const demoAdmins = new Set<string>();
	const demoBackupList = (id: string): MailboxBackup[] => {
		let list = demoBackups.get(id);
		if (!list) {
			list = [
				{
					id: `demo-backup-${id.slice(0, 6)}`,
					mailboxId: id,
					createdAt: Date.now() - 6 * 60 * 60_000,
					startedAt: Date.now() - 6 * 60 * 60_000,
					completedAt: Date.now() - 6 * 60 * 60_000 + 1200,
					status: "done",
					trigger: "scheduled",
					createdBy: "schedule",
					messageCount: mb(id).messages.size,
					sizeBytes: 48_000,
					error: null,
				},
			];
			demoBackups.set(id, list);
		}
		return list;
	};

	on("GET", "/health", () => ({ ok: true }));
	on("GET", "/me", (): Me => ({ email: world.user.email, isAdmin: true, mailboxes: world.accessible() }));
	on("GET", "/unified/threads", ({ url }) => {
		const label = url.searchParams.get("label") ?? "INBOX";
		const query = url.searchParams.get("q") ?? "";
		const cursor = url.searchParams.get("cursor") ?? undefined;
		const limit = Number(url.searchParams.get("limit") ?? 50);
		const tz = Number(url.searchParams.get("tz") ?? 0);
		const pages = world.accessible().map((mailbox) => {
			const store = world.mailbox(mailbox.id);
			const page = query ? store.search(query, cursor, limit, tz, world.user.email) : store.listThreads(label, cursor, limit, world.user.email);
			return { mailbox, page };
		});
		const merged = pages
			.flatMap(({ mailbox, page }) =>
				page.threads.map((thread) => ({
					...thread,
					mailboxId: mailbox.id,
					mailboxAddress: mailbox.address,
					mailboxDisplayName: mailbox.displayName,
				})),
			)
			.sort((a, b) => b.lastMessageAt - a.lastMessageAt || b.id.localeCompare(a.id));
		const threads = merged.slice(0, limit);
		const last = threads.at(-1);
		const more = merged.length > limit || pages.some(({ page }) => page.nextCursor !== null);
		return { threads, nextCursor: last && more ? `${last.lastMessageAt}_${last.id}` : null };
	});
	// The demo has no upstream to check against: it is always the latest release.
	on(
		"GET",
		"/admin/update",
		(): UpdateInfo => ({
			current: APP_VERSION,
			latest: APP_VERSION,
			releaseUrl: null,
			publishedAt: null,
			available: false,
			advisory: false,
			notes: null,
			seen: null,
			checkedAt: Date.now(),
			ok: true,
			deployedAt: null,
		}),
	);
	on("POST", "/admin/update/seen", () => undefined);
	on("GET", "/admin/backup", () => ({
		format: "cfw-mailbox-backup",
		version: 1,
		exportedAt: Date.now(),
		domains: world.domains,
		mailboxes: world.accessible().map(({ id, address, domain, displayName, createdAt }) => ({ id, address, domain, displayName, createdAt })),
		aliases: world.listAliases(),
		members: world.members,
		webhooks: world.webhooks.map(({ lastDelivery: _, ...endpoint }) => ({
			...endpoint,
			secretSealed: "demo-sealed-secret",
		})),
	}));
	on("POST", "/admin/backup/restore", async ({ body }) => {
		const { dryRun, backup } = await body();
		return {
			dryRun,
			summary: { domains: 0, mailboxes: 0, aliases: 0, members: 0, webhooks: 0, skipped: backup.domains.length + backup.mailboxes.length + backup.aliases.length + backup.members.length + backup.webhooks.length },
		};
	});

	// Admin: mailbox snapshots (finished immediately in the demo)
	on("GET", "/admin/backups/settings", () => demoBackupSettings);
	on("PUT", "/admin/backups/settings", async ({ body }) => {
		demoBackupSettings = { ...demoBackupSettings, ...(await body()) };
		return demoBackupSettings;
	});
	on("GET", "/admin/mailboxes/:id/backups", ({ params }) => demoBackupList(params[0]!));
	on("POST", "/admin/mailboxes/:id/backups", ({ params }) => {
		const id = params[0]!;
		const now = Date.now();
		const backup: MailboxBackup = {
			id: `demo-backup-${now}`,
			mailboxId: id,
			createdAt: now,
			startedAt: now,
			completedAt: now,
			status: "done",
			trigger: "manual",
			createdBy: world.user.email,
			messageCount: mb(id).messages.size,
			sizeBytes: 48_000,
			error: null,
		};
		demoBackupList(id).unshift(backup);
		return { backup };
	}, 202);
	on("DELETE", "/admin/mailboxes/:id/backups/:backup", ({ params }) => {
		const id = params[0]!;
		demoBackups.set(id, demoBackupList(id).filter((backup) => backup.id !== params[1]));
	});
	on("POST", "/admin/mailboxes/:id/backups/:backup/restore", ({ params }) => {
		const id = params[0]!;
		const backup = demoBackupList(id).find((item) => item.id === params[1]);
		if (!backup) throw new HttpError(404, "Backup not found");
		const now = Date.now();
		const job: ImportJob = {
			id: `demo-restore-${now}`,
			kind: "mbox",
			filename: "backup.mbox",
			size: backup.sizeBytes,
			status: "done",
			cursor: null,
			imported: 0,
			skipped: backup.messageCount,
			failed: 0,
			error: null,
			restoreId: backup.id,
			createdAt: now,
			updatedAt: now,
		};
		demoRestores.set(job.id, job);
		return job;
	}, 202);

	// Admin: the activity log (invented entries, enough for the filters and export)
	const demoAudit = () => {
		const mailbox = world.accessible()[0];
		return [
			{
				id: "demo-audit-1",
				action: "backup.created" as const,
				actor: "schedule",
				actorKind: "user" as const,
				actorToken: null,
				target: mailbox ? `demo-backup-${mailbox.id.slice(0, 6)}` : "demo-backup",
				detail: { trigger: "scheduled", status: "done" },
				createdAt: Date.now() - 6 * 60 * 60_000,
			},
			{
				id: "demo-audit-2",
				action: "mailbox.created" as const,
				actor: world.user.email,
				actorKind: "user" as const,
				actorToken: null,
				target: mailbox?.id ?? "demo-mailbox",
				detail: { address: mailbox?.address ?? "demo@example.test", domain: mailbox?.domain ?? "example.test" },
				createdAt: Date.now() - 24 * 60 * 60_000,
			},
		];
	};
	on("GET", "/admin/audit", () => demoAudit());
	on("GET", "/admin/audit/export", ({ url }) => {
		const format = url.searchParams.get("format") === "csv" ? "csv" : "json";
		const entries = demoAudit();
		const body =
			format === "csv"
				? `"createdAt","action","actor","actorKind","actorToken","target","detail"\r\n${entries
						.map((entry) =>
							[new Date(entry.createdAt).toISOString(), entry.action, entry.actor, entry.actorKind, "", entry.target, JSON.stringify(entry.detail)]
								.map((value) => `"${String(value).replace(/"/g, '""')}"`)
								.join(","),
						)
						.join("\r\n")}\r\n`
				: JSON.stringify(entries, null, 2);
		return new Response(body, {
			headers: {
				"content-type": format === "csv" ? "text/csv; charset=utf-8" : "application/json; charset=utf-8",
				"content-disposition": `attachment; filename="demo-audit.${format}"`,
			},
		});
	});

	// Admin
	on("GET", "/admin/domains", () => world.domains);
	on("GET", "/admin/health", () => ({
		ok: true,
		version: APP_VERSION,
		checks: [
			{ name: "directory", ok: true, detail: "Demo directory." },
			{ name: "r2", ok: true, detail: "Demo has no R2." },
			{ name: "email-service", ok: true, detail: "Demo sending is simulated." },
		],
	}));
	on("GET", "/admin/jobs", (): AdminJobs => ({
		inbound: { counts: { pending: 0, failed: 0 }, failed: [] },
		backups: { counts: { queued: 0, running: 0, failed: 0 }, failed: [] },
		imports: { running: 0, failed: 0, mailboxes: [], truncated: false },
		webhooks: { counts: { pending: 0, failed: 0 }, failed: [] },
		outbox: { queued: 0, failed: 0, mailboxes: [], truncated: false },
	}));
	on("GET", "/admin/users", (): DirectoryUsers => {
		const users = new Map<string, DirectoryUsers["users"][number]>();
		const add = (email: string, role?: "owner" | "member" | "viewer", mailbox?: { id: string; address: string; displayName: string }) => {
			let row = users.get(email);
			if (!row) {
				row = {
					email,
					isAdmin: email === world.user.email.toLowerCase() || demoAdmins.has(email),
					bootstrapAdmin: email === world.user.email.toLowerCase(),
					mailboxes: [],
					tokenCount: email === world.user.email.toLowerCase() ? world.listTokens().filter((token) => !token.revokedAt).length : 0,
					lastTokenUsedAt: null,
				};
				users.set(email, row);
			}
			if (role && mailbox && !row.mailboxes.some((m) => m.id === mailbox.id)) {
				row.mailboxes.push({ ...mailbox, role });
			}
		};
		for (const mailbox of world.accessible()) {
			add(world.user.email, "owner", mailbox);
			for (const member of world.listMembers(mailbox.id)) add(member.userEmail, member.role, mailbox);
		}
		for (const email of demoAdmins) add(email);
		return { users: [...users.values()].sort((a, b) => a.email.localeCompare(b.email)) };
	});
	on("POST", "/admin/users/:email/admin", ({ params }) => {
		const email = decodeURIComponent(params[0]!).toLowerCase();
		demoAdmins.add(email);
		return { email, createdAt: Date.now(), createdBy: world.user.email };
	}, 201);
	on("DELETE", "/admin/users/:email/admin", ({ params }) => void demoAdmins.delete(decodeURIComponent(params[0]!).toLowerCase()));
	// Setup checks from the same directory facts the Worker uses, without an
	// outside service. Mailbox activity comes from the demo's stored messages.
	on("GET", "/admin/domains/health", (): DomainHealth[] => {
		const mailboxes = world.accessible().map(({ role: _, ...mailbox }) => mailbox);
		const aliases = world.listAliases();
		const activityFor = (mailboxId: string) => {
			let lastReceivedAt: number | null = null;
			let lastSentAt: number | null = null;
			for (const message of world.mailbox(mailboxId).messages.values()) {
				if (message.labels.has("SENT")) {
					lastSentAt = lastSentAt === null ? message.sentAt : Math.max(lastSentAt, message.sentAt);
				} else if (!message.labels.has("DRAFT") && !message.labels.has("OUTBOX")) {
					lastReceivedAt = lastReceivedAt === null ? message.receivedAt : Math.max(lastReceivedAt, message.receivedAt);
				}
			}
			return { lastReceivedAt, lastSentAt };
		};
		return world.domains.map((domain): DomainHealth => {
			const boxes = mailboxes.filter((m) => m.domain === domain.domain);
			const activity = boxes.map((m) => activityFor(m.id));
			const lastReceivedAt = activity.reduce<number | null>(
				(latest, value) => (value.lastReceivedAt === null ? latest : latest === null ? value.lastReceivedAt : Math.max(latest, value.lastReceivedAt)),
				null,
			);
			const lastSentAt = activity.reduce<number | null>(
				(latest, value) => (value.lastSentAt === null ? latest : latest === null ? value.lastSentAt : Math.max(latest, value.lastSentAt)),
				null,
			);
			const aliasCount = aliases.filter((alias) => alias.address.slice(alias.address.lastIndexOf("@") + 1) === domain.domain).length;
			const catchAll = domain.catchAllMailboxId ? boxes.find((m) => m.id === domain.catchAllMailboxId) : undefined;
			return {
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
					{
						id: "aliases",
						label: "Aliases",
						state: "info",
						detail: aliasCount ? `${aliasCount} alias${aliasCount === 1 ? "" : "es"}` : "No aliases.",
					},
				],
			};
		});
	});
	on("POST", "/admin/domains", async ({ body }) => world.addDomain((await body()).domain), 201);
	on("DELETE", "/admin/domains/:d", ({ params }) => void world.removeDomain(decodeURIComponent(params[0]!)));
	on("PUT", "/admin/domains/:d/catch-all", async ({ params, body }) =>
		world.setCatchAll(decodeURIComponent(params[0]!), (await body()).mailboxId ?? null),
	);
	on("GET", "/admin/aliases", ({ url }) => world.listAliases(url.searchParams.get("mailboxId") ?? undefined));	on("POST", "/admin/aliases", async ({ body }) => {
		const { address, mailboxId, displayName } = await body();
		return world.addAlias(address, mailboxId, displayName ?? "");
	}, 201);
	on("PATCH", "/admin/aliases/:address", async ({ params, body }) => {
		const { displayName } = await body();
		return world.setAliasDisplayName(decodeURIComponent(params[0]!), displayName ?? "");
	});
	on("DELETE", "/admin/aliases/:address", ({ params }) => void world.deleteAlias(decodeURIComponent(params[0]!)));
	on("GET", "/admin/mailboxes", () => world.accessible().map(({ role: _, ...m }) => m));
	on("POST", "/admin/mailboxes", async ({ body }) => world.createMailbox(await body()), 201);
	on("PATCH", "/admin/mailboxes/:id", async ({ params, body }) => world.setMailboxDisplayName(params[0]!, (await body()).displayName));
	on("DELETE", "/admin/mailboxes/:id", ({ params }) => void world.deleteMailbox(params[0]!));
	on("GET", "/admin/mailboxes/:id/members", ({ params }) => world.listMembers(params[0]!));
	on("PUT", "/admin/mailboxes/:id/members", async ({ params, body }) => {
		const { email, role } = await body();
		return world.setMember(params[0]!, email, role);
	});
	on("DELETE", "/admin/mailboxes/:id/members/:email", ({ params }) => void world.removeMember(params[0]!, decodeURIComponent(params[1]!)));

	// API tokens (demo: listed and managed, never accepted as credentials)
	on("GET", "/tokens", () => world.listTokens());
	on("POST", "/tokens", async ({ body }) => world.createToken(await body()), 201);
	on("DELETE", "/tokens/:id", ({ params }) => void world.revokeToken(params[0]!));

	// Webhooks (demo: endpoints and deliveries are simulated in memory; nothing is POSTed)
	on("GET", "/webhooks", () => world.listWebhooks());
	on("POST", "/webhooks", async ({ body }) => world.createWebhook(await body()), 201);
	on("GET", "/webhooks/:id", ({ params }) => world.getWebhook(params[0]!));
	on("PATCH", "/webhooks/:id", async ({ params, body }) => world.updateWebhook(params[0]!, await body()));
	on("DELETE", "/webhooks/:id", ({ params }) => void world.deleteWebhook(params[0]!));
	on("POST", "/webhooks/:id/rotate-secret", ({ params }) => world.rotateWebhookSecret(params[0]!));
	on("POST", "/webhooks/:id/test", ({ params }) => world.testWebhook(params[0]!));
	on(
		"GET",
		"/webhooks/:id/deliveries",
		({ params, url }) => world.listWebhookDeliveries(params[0]!, Number(url.searchParams.get("limit") ?? 50)),
	);
	on("POST", "/webhooks/deliveries/:delivery/retry", ({ params }) => world.retryWebhookDelivery(params[0]!));
	// The in-app WebSocket still carries live updates; the demo has no SSE server.
	on(
		"GET",
		"/events",
		() =>
			new Response("retry: 5000\n: the demo has no event stream\n\n", {
				headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store" },
			}),
	);

	// Extensions
	// Every ID in shared/extensions.ts must have a status here, or this record doesn't type-check.
	const templates: TemplatesSettings = { enabled: false, templates: [] };
	const followUps: FollowUpsSettings = { enabled: false, followUps: [] };
	const unsubscribe: UnsubscribeSettings = { enabled: false, history: [] };
	const calendar: CalendarSettings = { enabled: false, sidebar: false, events: [] };
	const demoStatus: Record<ExtensionId, () => { enabled: boolean; ready: boolean }> = {
		ai: () => ({ enabled: world.ai.enabled, ready: world.isReady }),
		tracking: () => ({ enabled: world.tracking.enabled, ready: world.tracking.ready }),
		templates: () => ({ enabled: templates.enabled, ready: true }),
		followups: () => ({ enabled: followUps.enabled, ready: true }),
		unsubscribe: () => ({ enabled: unsubscribe.enabled, ready: true }),
		calendar: () => ({ enabled: calendar.enabled, ready: true }),
	};
	on("GET", "/extensions", (): ExtensionInfo[] =>
		(Object.keys(EXTENSIONS) as ExtensionId[]).map((id) => ({ id, ...EXTENSIONS[id], ...demoStatus[id]() })),
	);
	on("GET", "/extensions/ai", () => world.ai);
	on("PUT", "/extensions/ai", async ({ body }) => {
		const { apiKey, ...rest } = await body();
		world.ai = { ...world.ai, ...rest };
		if (apiKey === null) Object.assign(world.ai, { hasKey: false, keyHint: null });
		else if (typeof apiKey === "string" && apiKey) Object.assign(world.ai, { hasKey: true, keyHint: apiKey.slice(-4) });
		return world.ai;
	});
	on("GET", "/extensions/ai/models", () => [
		{ id: world.ai.model || "demo-model", name: `${world.ai.model || "demo-model"} (demo)` },
		{ id: "demo-model-large", name: "demo-model-large (demo)" },
	]);
	on("POST", "/extensions/ai/test", () => ({ ok: true, reply: "OK" }));
	on("POST", "/extensions/ai/rewrite", async ({ body }) => ai.textStream(ai.rewrite(await body())));

	on("GET", "/extensions/tracking", () => world.tracking);
	on("PUT", "/extensions/tracking", async ({ body }) => {
		const update = await body();
		world.tracking = { ...world.tracking, ...update };
		return world.tracking;
	});

	on("GET", "/extensions/templates", () => templates);
	on("PUT", "/extensions/templates", async ({ body }) => {
		const update = await body();
		if (update.enabled !== undefined) templates.enabled = update.enabled;
		if (update.templates) templates.templates = update.templates.map((t: { updatedAt?: number }) => ({ ...t, updatedAt: t.updatedAt ?? Date.now() }));
		return templates;
	});

	on("GET", "/extensions/followups", () => followUps);
	on("PUT", "/extensions/followups", async ({ body }) => {
		const update = await body();
		if (update.enabled !== undefined) followUps.enabled = update.enabled;
		if (update.followUps) followUps.followUps = update.followUps;
		return followUps;
	});
	on("GET", "/extensions/followups/status", ({ url }) => {
		const mailboxId = url.searchParams.get("mailboxId") ?? "";
		const mailbox = mb(mailboxId);
		const me = normalizeAddress(mailbox.address);
		return followUps.followUps
			.filter((f) => f.mailboxId === mailboxId)
			.map((f) => {
				const thread = mailbox.getThread(f.threadId);
				if (!thread) return { ...f, subject: null, replied: false };
				const replied = thread.messages.some((m) => normalizeAddress(m.from.address) !== me && m.receivedAt >= f.createdAt);
				return { ...f, subject: thread.thread.subject, replied };
			});
	});
	on("POST", "/extensions/followups", async ({ body }) => {
		const b = await body();
		const followUp = { id: crypto.randomUUID(), ...b, createdAt: Date.now() };
		followUps.followUps.push(followUp);
		return followUp;
	}, 201);
	on("PATCH", "/extensions/followups/:id", async ({ params, body }) => {
		const { dueAt } = await body();
		followUps.followUps = followUps.followUps.map((f) => (f.id === params[0] ? { ...f, dueAt } : f));
		return followUps;
	});
	on("DELETE", "/extensions/followups/:id", ({ params }) => {
		followUps.followUps = followUps.followUps.filter((f) => f.id !== params[0]);
		return followUps;
	});
	on("DELETE", "/extensions/followups/draft/:draft", ({ params }) => {
		followUps.followUps = followUps.followUps.filter((f) => f.draftId !== params[0]);
		return followUps;
	});

	on("GET", "/extensions/unsubscribe", () => unsubscribe);
	on("PUT", "/extensions/unsubscribe", async ({ body }) => {
		const update = await body();
		if (update.enabled !== undefined) unsubscribe.enabled = update.enabled;
		return unsubscribe;
	});
	on("GET", "/extensions/unsubscribe/info", ({ url }) => {
		const mailbox = mb(url.searchParams.get("mailboxId") ?? "");
		const thread = mailbox.getThread(url.searchParams.get("threadId") ?? "");
		if (!thread) throw new HttpError(404, "Thread not found");
		const message = [...thread.messages].reverse().find((m) => m.hasRaw);
		if (!message) throw new HttpError(404, "There's no received message here to check.");
		// The demo keeps no raw messages, so there are no headers to read.
		return { messageId: message.id, sender: message.from, listId: null, url: null, oneClick: false, mailto: null };
	});
	on("POST", "/extensions/unsubscribe/one-click", () => {
		throw new HttpError(400, "This sender doesn't offer one-click unsubscribe in the demo.");
	});

	on("GET", "/extensions/calendar", () => calendar);
	on("PUT", "/extensions/calendar", async ({ body }) => {
		const update = await body();
		if (update.enabled !== undefined) calendar.enabled = update.enabled;
		if (update.sidebar !== undefined) calendar.sidebar = update.sidebar;
		if (update.events) calendar.events = update.events.map((e: { createdAt?: number }) => ({ ...e, createdAt: e.createdAt ?? Date.now() }));
		return calendar;
	});
	on("GET", "/extensions/calendar/export.ics", () => {
		const stamp = (date: string) => date.replaceAll("-", "");
		const lines = [
			"BEGIN:VCALENDAR",
			"VERSION:2.0",
			"PRODID:-//cfw-mailbox demo//EN",
			...calendar.events.flatMap((event) => [
				"BEGIN:VEVENT",
				`UID:${event.uid ?? `demo-${event.id}@cfw-mailbox`}`,
				`DTSTART;VALUE=DATE:${stamp(event.date)}`,
				`SUMMARY:${event.title.replace(/[\r\n]/g, " ")}`,
				...(event.note ? [`DESCRIPTION:${event.note.replace(/[\r\n]/g, "\\n")}`] : []),
				"END:VEVENT",
			]),
			"END:VCALENDAR",
		];
		return new Response(lines.join("\r\n"), {
			headers: {
				"content-type": "text/calendar; charset=utf-8",
				"content-disposition": 'attachment; filename="demo-calendar.ics"',
			},
		});
	});
	on("POST", "/extensions/calendar/import.ics", async ({ body }) => {
		const { ics } = await body();
		const blocks = String(ics ?? "").match(/BEGIN:VEVENT[\s\S]*?END:VEVENT/gi) ?? [];
		for (const block of blocks) {
			const start = /DTSTART[^:]*:(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2}))?/i.exec(block);
			if (!start) continue;
			const uid = /\r?\nUID:([^\r\n]+)/i.exec(block)?.[1]?.trim() ?? `demo-${crypto.randomUUID()}`;
			const title = /\r?\nSUMMARY:([^\r\n]*)/i.exec(block)?.[1]?.trim() || "Imported event";
			const note = /\r?\nDESCRIPTION:([^\r\n]*)/i.exec(block)?.[1]?.replace(/\\n/g, "\n").trim() ?? "";
			const event = {
				id: `demo-${uid.slice(0, 32)}`,
				date: `${start[1]}-${start[2]}-${start[3]}`,
				time: start[4] && start[5] ? `${start[4]}:${start[5]}` : null,
				title,
				note,
				uid,
				createdAt: Date.now(),
			};
			const existing = calendar.events.findIndex((item) => item.uid === uid || item.id === event.id);
			if (existing >= 0) calendar.events[existing] = event;
			else if (calendar.events.length < 500) calendar.events.push(event);
		}
		return calendar;
	});

	// Mailbox: reading and organising
	on("GET", "/mailboxes/:id/labels", ({ params }) => mb(params[0]).listLabels());
	on("GET", "/mailboxes/:id/members", ({ params }) => world.listMembers(params[0]!));
	on("PUT", "/mailboxes/:id/members/:email", async ({ params, body }) => {
		const { role } = await body();
		return world.setMember(params[0]!, decodeURIComponent(params[1]!), role);
	});
	on("DELETE", "/mailboxes/:id/members/:email", ({ params }) => {
		world.removeMember(params[0]!, decodeURIComponent(params[1]!));
	});
	on("POST", "/mailboxes/:id/labels", async ({ params, body }) => {
		const { name, color } = await body();
		return mb(params[0]).createLabel(String(name).trim(), color ?? null);
	}, 201);
	on("PATCH", "/mailboxes/:id/labels/:label", async ({ params, body }) => void mb(params[0]).updateLabel(params[1]!, await body()));
	on("DELETE", "/mailboxes/:id/labels/:label", ({ params }) => void mb(params[0]).deleteLabel(params[1]!));
	on("POST", "/mailboxes/:id/threads/modify", async ({ params, body }) => {
		const b = await body();
		return mb(params[0]).modifyThreads(b.threadIds, b.addLabelIds, b.removeLabelIds);
	});
	on("POST", "/mailboxes/:id/messages/modify", async ({ params, body }) => mb(params[0]).modifyMessages((await body()).changes));
	on("POST", "/mailboxes/:id/threads/delete", async ({ params, body }) => mb(params[0]).deleteThreads((await body()).threadIds));
	on("GET", "/mailboxes/:id/threads", ({ params, url }) => {
		const q = url.searchParams;
		const limit = Math.min(100, Number(q.get("limit") ?? 50));
		const cursor = q.get("cursor") ?? undefined;
		if (q.has("q")) return mb(params[0]).search(q.get("q")!, cursor, limit, Number(q.get("tz") ?? 0), world.user.email);
		return mb(params[0]).listThreads(q.get("label") ?? "INBOX", cursor, limit, world.user.email);
	});
	on("GET", "/mailboxes/:id/threads/:thread", ({ params }) => {
		const t = mb(params[0]).getThread(params[1]!);
		if (!t) throw new HttpError(404, "Thread not found");
		return t;
	});
	on("POST", "/mailboxes/:id/threads/:thread/assign", async ({ params, body }) => {
		const to = (await body()).to as string | null;
		mb(params[0]).assignThread(params[1]!, to);
		return { threadId: params[1], assignedTo: to === null ? null : to.trim().toLowerCase() };
	});
	on("POST", "/mailboxes/:id/threads/:thread/notes", async ({ params, body }) => {
		const input = await body();
		return mb(params[0]).addThreadNote(params[1]!, world.user.email, input.body, input.mentions ?? []);
	}, 201);
	on("DELETE", "/mailboxes/:id/threads/:thread/notes/:note", ({ params }) => void mb(params[0]).deleteThreadNote(params[1]!, params[2]!, world.user.email, true));
	// The ledger for a sent message. Click redirects need a server (`/c/…`), so the
	// demo shows seeded clicks and opens but does not record new ones.
	on("GET", "/mailboxes/:id/messages/:message/delivery", ({ params }) => {
		const delivery = mb(params[0]).getDelivery(params[1]!);
		if (!delivery) throw new HttpError(404, "Message not found");
		return delivery;
	});
	on("POST", "/mailboxes/:id/threads/snooze", async ({ params, body }) => {
		const b = await body();
		return mb(params[0]).snoozeThreads(b.threadIds, b.until);
	});
	on("POST", "/mailboxes/:id/threads/unsnooze", async ({ params, body }) => mb(params[0]).unsnoozeThreads((await body()).threadIds));
	on("GET", "/mailboxes/:id/contacts", ({ params, url }) => mb(params[0]).listContacts(url.searchParams.get("q") ?? "", Number(url.searchParams.get("limit") ?? 8)));
	on("GET", "/mailboxes/:id/blocked-senders", ({ params }) => mb(params[0]).blockedSenders);
	on("POST", "/mailboxes/:id/blocked-senders", async ({ params, body }) => mb(params[0]).blockSender((await body()).value), 201);
	on("DELETE", "/mailboxes/:id/blocked-senders/:blocked", ({ params }) => void mb(params[0]).unblockSender(params[1]!));
	on("GET", "/mailboxes/:id/screener", ({ params }) => mb(params[0]).listScreener());
	on("GET", "/mailboxes/:id/screener/:sender", ({ params }) => mb(params[0]).screenerThreads(decodeURIComponent(params[1]!)));
	on("POST", "/mailboxes/:id/screener/:sender", async ({ params, body }) => {
		const { action } = await body();
		return mb(params[0]).screenerAction(decodeURIComponent(params[1]!), action);
	});
	on("GET", "/mailboxes/:id/address-book", ({ params }) => mb(params[0]).listSavedContacts());
	on("GET", "/mailboxes/:id/address-book/other", ({ params }) => mb(params[0]).listOtherContacts());
	on("POST", "/mailboxes/:id/address-book", async ({ params, body }) => mb(params[0]).saveContact(null, await body()), 201);
	on("PUT", "/mailboxes/:id/address-book/:contact", async ({ params, body }) => mb(params[0]).saveContact(params[1]!, await body()));
	on("POST", "/mailboxes/:id/address-book/delete", async ({ params, body }) => mb(params[0]).deleteContacts((await body()).contactIds));
	on("POST", "/mailboxes/:id/address-book/import", async ({ params, body }) => {
		const cards = parseVCards((await body()).vcf);
		if (!cards.length) throw new HttpError(400, "No contacts found. Choose a .vcf (vCard) file.");
		return mb(params[0]).importContacts(cards);
	});
	on("GET", "/mailboxes/:id/address-book/groups", ({ params, url }) =>
		mb(params[0]).listContactGroups(url.searchParams.get("q") ?? "", Number(url.searchParams.get("limit") ?? ADDRESS_BOOK_LIMITS.groups)),
	);
	on("GET", "/mailboxes/:id/address-book/groups/:group", ({ params }) => {
		const group = mb(params[0]).getContactGroup(params[1]!);
		if (!group) throw new HttpError(404, "Group not found");
		return group;
	});
	on("POST", "/mailboxes/:id/address-book/groups", async ({ params, body }) => mb(params[0]).saveContactGroup(null, await body()), 201);
	on("PUT", "/mailboxes/:id/address-book/groups/:group", async ({ params, body }) => mb(params[0]).saveContactGroup(params[1]!, await body()));
	on("DELETE", "/mailboxes/:id/address-book/groups/:group", ({ params }) => void mb(params[0]).deleteContactGroup(params[1]!));
	on("GET", "/mailboxes/:id/mail-merges", ({ params }) => mb(params[0]).listMailMerges());
	on("GET", "/mailboxes/:id/mail-merges/:merge", ({ params }) => {
		const merge = mb(params[0]).getMailMerge(params[1]!);
		if (!merge) throw new HttpError(404, "Mail merge not found");
		return merge;
	});
	on("POST", "/mailboxes/:id/mail-merges", async ({ params, body }) => mb(params[0]).createMailMerge(await body()), 201);
	on("POST", "/mailboxes/:id/mail-merges/:merge/cancel", ({ params }) => mb(params[0]).cancelMailMerge(params[1]!));
	on("GET", "/mailboxes/:id/filters", ({ params }) => mb(params[0]).filters);
	on("POST", "/mailboxes/:id/filters/preview", async ({ params, body }) => mb(params[0]).previewFilter((await body()).query));
	on("POST", "/mailboxes/:id/filters", async ({ params, body }) => {
		const b = await body();
		return mb(params[0]).createFilter(b.query, b.actions, !!b.applyToExisting);
	}, 201);
	on("PATCH", "/mailboxes/:id/filters/:filter", async ({ params, body }) => mb(params[0]).updateFilter(params[1]!, await body()));
	on("POST", "/mailboxes/:id/filters/reorder", async ({ params, body }) => mb(params[0]).reorderFilters((await body()).ids));
	on("DELETE", "/mailboxes/:id/filters/:filter", ({ params }) => void mb(params[0]).deleteFilter(params[1]!));
	on("GET", "/mailboxes/:id/settings", ({ params }) => mb(params[0]).settings);
	on("PATCH", "/mailboxes/:id/settings", async ({ params, body }) => mb(params[0]).updateSettings(await body()));
	on("GET", "/mailboxes/:id/usage", ({ params }) => mb(params[0]).usage());
	on("POST", "/mailboxes/:id/retention/preview", async ({ params, body }) => mb(params[0]).previewRetention(await body()));
	on("POST", "/mailboxes/:id/retention/run", ({ params }) => mb(params[0]).runRetention());
	// Local analytics for a range of days, bucketed in the caller's time offset.
	on("GET", "/mailboxes/:id/analytics", ({ params, url }) => {
		const days = Number(url.searchParams.get("days") ?? 30);
		const tz = Number(url.searchParams.get("tz") ?? 0);
		if (days !== 7 && days !== 30 && days !== 90) throw new HttpError(400, "days must be 7, 30 or 90");
		if (!Number.isInteger(tz)) throw new HttpError(400, "tz must be a whole number of minutes");
		return mb(params[0]).analytics({ days, tzOffsetMinutes: tz });
	});

	// Mailbox: agent send approvals
	on("GET", "/mailboxes/:id/approvals", ({ params, url }) => {
		const box = mb(params[0]);
		if (url.searchParams.get("count")) return { count: box.countPendingApprovals() };
		return box.listApprovals((url.searchParams.get("status") as ApprovalStatus | null) ?? undefined, Number(url.searchParams.get("limit") ?? 50));
	});
	on("GET", "/mailboxes/:id/approvals/:approval", ({ params }) => {
		const approval = mb(params[0]).getApproval(params[1]!);
		if (!approval) throw new HttpError(404, "Approval not found");
		return approval;
	});
	on("PATCH", "/mailboxes/:id/approvals/:approval", async ({ params, body }) => {
		const { binding, ...fields } = (await body()) as { binding?: string };
		return mb(params[0]).updateApprovalDraft(params[1]!, fields, binding);
	});
	on("POST", "/mailboxes/:id/approvals/:approval/approve", async ({ params, body }) => {
		const payload = (await body().catch(() => null)) as { binding?: string } | null;
		return mb(params[0]).approveApproval(params[1]!, world.user.email, payload?.binding);
	});
	on("POST", "/mailboxes/:id/approvals/:approval/reject", async ({ params, body }) => {
		const payload = await body().catch(() => null);
		mb(params[0]).rejectApproval(params[1]!, world.user.email, payload?.note ?? null);
	});

	// Mailbox: imports (demo: two invented messages instead of a real upload)
	on("GET", "/mailboxes/:id/imports", ({ params }) => world.listImports(params[0]!));
	on("GET", "/mailboxes/:id/imports/:import", ({ params }) => demoRestores.get(params[1]!) ?? world.getImport(params[0]!, params[1]!));
	on("POST", "/mailboxes/:id/imports", async ({ params, body }) => world.createImport(params[0]!, await body()), 201);
	on("PUT", "/mailboxes/:id/imports/:import/parts/:part", async ({ params, request }) => {
		await request.body?.cancel().catch(() => {});
		return world.uploadImportPart(params[0]!, params[1]!, Number(params[2]));
	});
	on("POST", "/mailboxes/:id/imports/:import/complete", ({ params }) => world.completeImport(params[0]!, params[1]!));
	on("POST", "/mailboxes/:id/imports/:import/pause", ({ params }) => world.pauseImport(params[0]!, params[1]!));
	on("POST", "/mailboxes/:id/imports/:import/resume", ({ params }) => world.resumeImport(params[0]!, params[1]!));
	on("POST", "/mailboxes/:id/imports/:import/cancel", ({ params }) => world.cancelImport(params[0]!, params[1]!));

	// Mailbox: writing
	on("POST", "/mailboxes/:id/drafts", async ({ params, body }) => mb(params[0]).createDraft(await body()), 201);
	on("GET", "/mailboxes/:id/drafts/:draft", ({ params }) => {
		const d = mb(params[0]).getDraft(params[1]!);
		if (!d) throw new HttpError(404, "Draft not found");
		return d;
	});
	on("PUT", "/mailboxes/:id/drafts/:draft", async ({ params, body }) => {
		const { version, ...fields } = await body();
		return mb(params[0]).updateDraft(params[1]!, fields, version);
	});
	on("DELETE", "/mailboxes/:id/drafts/:draft", ({ params }) => void mb(params[0]).discardDraft(params[1]!));
	on("POST", "/mailboxes/:id/drafts/:draft/attachments", async ({ params, url, request }) => {
		const filename = (url.searchParams.get("filename") ?? "").trim();
		if (!filename) throw new HttpError(400, "filename is required");
		const blob = await request.blob();
		if (blob.size > 25 * 1024 * 1024) throw new HttpError(413, "Attachments can be at most 25 MB");
		const mimeType = request.headers.get("content-type")?.split(";")[0]?.trim() || "application/octet-stream";
		return mb(params[0]).addDraftAttachment(params[1]!, { filename, mimeType, dataUrl: await blobToDataUrl(blob) });
	}, 201);
	on("DELETE", "/mailboxes/:id/drafts/:draft/attachments/:att", ({ params }) => void mb(params[0]).removeDraftAttachment(params[1]!, params[2]!));
	on("POST", "/mailboxes/:id/drafts/:draft/send", async ({ params, body }) => {
		const payload = await body().catch(() => null);
		return mb(params[0]).sendDraft(params[1]!, payload?.at);
	});
	on("POST", "/mailboxes/:id/drafts/:draft/cancel-send", ({ params }) => mb(params[0]).cancelSend(params[1]!));

	// Mailbox: AI Assistant
	const requireAi = () => {
		if (!world.ai.enabled) throw new HttpError(403, "Turn on the AI Assistant first");
	};
	on("POST", "/mailboxes/:id/ai/summarize", async ({ params, body }) => {
		requireAi();
		const box = mb(params[0]);
		const { threadId } = await body();
		const thread = box.getThread(threadId);
		if (!thread) throw new HttpError(404, "Thread not found");
		return ai.textStream(ai.summarize(thread, box.address, world.summaries.get(threadId)));
	});
	on("POST", "/mailboxes/:id/ai/write", async ({ params, body }) => {
		requireAi();
		const box = mb(params[0]);
		const req = await body();
		const parent = req.parentMessageId ? box.messages.get(req.parentMessageId) : undefined;
		return ai.textStream(ai.write(req, box, parent));
	});
	on("POST", "/mailboxes/:id/ai/chat", async ({ params, body }) => {
		requireAi();
		const { messages } = (await body()) as { messages: UIMessage[] };
		return ai.chat(messages, mb(params[0]));
	});

	return async function handle(path: string, request: Request): Promise<Response> {
		const url = new URL(request.url);
		const method = request.method.toUpperCase();
		try {
			for (const [m, pattern, handler, status] of routes) {
				const match = m === method && pattern.exec(path);
				if (!match) continue;
				const result = await handler({ params: match.slice(1), url, request, body: () => request.json() });
				// Small, varied latency, so loading states look real.
				await new Promise((r) => setTimeout(r, 60 + Math.random() * 120));
				return result instanceof Response ? result : json(result, status);
			}
			return json({ error: "Not found" }, 404);
		} catch (err) {
			if (err instanceof HttpError) return json({ error: err.message }, err.status);
			console.error("[demo]", err);
			return json({ error: "Internal error" }, 500);
		}
	};
}
