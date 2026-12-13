import { api } from "./api";
import { importApi } from "./api/import";
import { handleEmailEventBatch } from "./email/events";
import { handleInbound } from "./email/inbound";
import { handleInboundRepairBatch, handleInboundRepairDeadLetters } from "./email/repair";
import { INBOUND_REPAIR_DLQ, INBOUND_REPAIR_QUEUE } from "./email/repair-job";
import { withSecurityHeaders } from "./lib/security-headers";
import { handleMcp } from "./mcp";
import { getRegistry } from "./registry/RegistryDO";
import { handleClick, handleTracking } from "../extensions/tracking/route";

export { MailboxDO } from "./mailbox/MailboxDO";
export { RegistryDO } from "./registry/RegistryDO";

type Fallback = (request: Request, env: Env, ctx: ExecutionContext) => Promise<Response> | Response;

/**
 * The Worker's handlers. `/api/*` goes to the API; every other request goes to
 * `fallback` (the React Router app in production, a 404 in tests).
 */
export function createWorker(fallback: Fallback) {
	return {
		async fetch(request, env, ctx) {
			const { pathname } = new URL(request.url);
			const response =
				pathname === "/api" || pathname.startsWith("/api/")
					? await api.fetch(request, env, ctx)
					: pathname.startsWith("/t/")
						? await handleTracking(request, env, ctx)
						: pathname.startsWith("/c/")
							? await handleClick(request, env, ctx)
							: pathname === "/internal/import" || pathname.startsWith("/internal/import/")
								? await importApi.fetch(request, env, ctx)
								: pathname === "/mcp"
									? await handleMcp(request, env)
									: await fallback(request, env, ctx);
			return withSecurityHeaders(request, response);
		},
		async email(message, env, ctx) {
			await handleInbound(message, env, ctx);
		},
		async queue(batch: MessageBatch<unknown>, env: Env, ctx: ExecutionContext) {
			if (batch.queue === INBOUND_REPAIR_QUEUE) return handleInboundRepairBatch(batch, env, ctx);
			if (batch.queue === INBOUND_REPAIR_DLQ) return handleInboundRepairDeadLetters(batch, env);
			// Cloudflare Email Service delivery events arrive here. The consumer
			// binding is documented in docs/deploying.md.
			await handleEmailEventBatch(batch, env);
		},
		async scheduled(_controller, env, _ctx) {
			// Queue today's snapshots; the registry alarm writes them one at a time so
			// a large mailbox cannot hold up the rest of the cron run.
			const queued = await getRegistry(env).enqueueScheduledBackups();
			if (queued) console.log(`Queued ${queued} mailbox backup${queued === 1 ? "" : "s"}.`);
		},
	} satisfies ExportedHandler<Env>;
}
