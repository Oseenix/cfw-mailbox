#!/usr/bin/env node
/**
 * Creates the Queues that Cloudflare Email Service events and inbound repairs use.
 *
 * Queues are account resources, so a Worker cannot create them at runtime.
 * `pnpm run deploy` runs this before `wrangler deploy`, and it is safe to re-run.
 * Set SKIP_QUEUE_SETUP=1 when the queues are managed outside this project.
 */
import { execFileSync } from "node:child_process";

const QUEUES = [
	"cfw-mailbox-email-events",
	"cfw-mailbox-email-events-dlq",
	"cfw-mailbox-inbound-repair",
	"cfw-mailbox-inbound-repair-dlq",
];

if (process.env.SKIP_QUEUE_SETUP === "1") {
	console.log("Queue setup skipped (SKIP_QUEUE_SETUP=1).");
	process.exit(0);
}

const pnpm = process.platform === "win32" ? "pnpm.cmd" : "pnpm";

function createQueue(name) {
	try {
		execFileSync(pnpm, ["exec", "wrangler", "queues", "create", name], { stdio: "pipe" });
		console.log(`Created queue ${name}.`);
	} catch (error) {
		const output = `${error.stdout ?? ""}\n${error.stderr ?? ""}`.toString();
		if (/already exists|already taken|11009/i.test(output)) {
			console.log(`Queue ${name} already exists.`);
			return;
		}
		console.error(`Could not create queue ${name}.`);
		if (output.trim()) console.error(output.trim());
		process.exit(1);
	}
}

for (const name of QUEUES) createQueue(name);
