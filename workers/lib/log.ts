/**
 * Small structured log lines for requests. They never carry mail bodies, query
 * strings, tokens or secrets: only a request ID, the method, the path and the
 * response status.
 */

const MAX_TEXT = 300;

function clean(value: string): string {
	return value.replace(/[\r\n\t]+/g, " ").trim().slice(0, MAX_TEXT);
}

/** Fields of a background event: identifiers, counts and short error texts, never mail content. */
export type EventFields = Record<string, string | number | null>;

/** One structured line for background work (queues, alarms), in the same shape as request errors. */
export function logEvent(level: "info" | "warn" | "error", message: string, fields: EventFields): void {
	const cleaned: EventFields = {};
	for (const [key, value] of Object.entries(fields)) cleaned[key] = typeof value === "string" ? clean(value) : value;
	const line = JSON.stringify({ level, message, ...cleaned });
	if (level === "error") console.error(line);
	else if (level === "warn") console.warn(line);
	else console.log(line);
}

export interface RequestErrorLog {
	requestId: string;
	method: string;
	path: string;
	status: number;
}

export function logRequestError(fields: RequestErrorLog): void {
	console.error(
		JSON.stringify({
			level: fields.status >= 500 ? "error" : "warn",
			message: "request failed",
			requestId: clean(fields.requestId),
			method: clean(fields.method),
			path: clean(fields.path),
			status: fields.status,
		}),
	);
}
