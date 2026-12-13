// Secrets aren't in wrangler.jsonc, so `wrangler types` only sees them when a .dev.vars defines
// them. Declaring them here keeps the Env type the same everywhere; at runtime an unset secret
// is undefined, which the code treats like an empty string.
interface CfwMailboxSecrets {
	ACCESS_TEAM_DOMAIN: string;
	ACCESS_AUD: string;
	ADMIN_EMAILS: string;
	DEV_USER_EMAIL: string;
	/** Encrypts users' AI provider keys at rest. Any long random string. */
	ENCRYPTION_KEY: string;
	/** Signs Open Tracking pixel URLs. Optional: without it the extension is unavailable. */
	TRACKING_SECRET: string;
	/** Optional public origin for tracking pixels. Defaults to the origin of the send request. */
	APP_ORIGIN?: string;
	/** Comma-separated domains whose new messages start with Open Tracking on (e.g. school.example). */
	TRACK_BY_DEFAULT_DOMAINS: string;
	/** Legacy shared bearer token for the MCP endpoint (`/mcp`); API tokens are preferred. */
	MCP_TOKEN: string;
	/** Optional email the legacy MCP token acts as. Defaults to the first admin. */
	MCP_USER_EMAIL: string;
	/** Optional; enables /internal/import when at least 32 characters. Unset after migrating. */
	IMPORT_TOKEN: string;
	/** Optional URL for plus-addressed replies. Unset: no webhook is sent. */
	REPLY_WEBHOOK_URL: string;
	/** Optional bearer token sent with each reply-webhook request. */
	REPLY_WEBHOOK_SECRET: string;
	/**
	 * Optional authserv-id for the trusted Authentication-Results header.
	 * Defaults to Cloudflare Email Routing's `mx.cloudflare.net`.
	 */
	AUTH_RESULTS_AUTHSERV_ID: string;
	/**
	 * Optional Cloudflare API token for the admin Email Service event setup.
	 * Needs Queues Write and Zone Read. Leave unset to keep the button disabled.
	 */
	EVENTS_SETUP_TOKEN?: string;
	/** The Cloudflare account that owns the delivery-events queue. */
	CLOUDFLARE_ACCOUNT_ID?: string;
	/**
	 * Inbound repair queue producer. Optional: a deployment that removes the binding
	 * from wrangler.jsonc keeps sender retries only.
	 */
	INBOUND_REPAIR?: Queue<import("./email/repair-job").InboundRepairJob>;
}
interface Env extends CfwMailboxSecrets {}
declare namespace Cloudflare {
	interface Env extends CfwMailboxSecrets {}
}
