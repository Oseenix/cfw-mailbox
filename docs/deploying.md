# Deploying

## With the button

1. Click **Deploy to Cloudflare** in the [README](../README.md). It forks the repository into your GitHub or GitLab account, creates the R2 bucket, Durable Objects and delivery-events queues, and deploys the Worker. It asks for `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`, `ADMIN_EMAILS` and `ENCRYPTION_KEY`; you can leave the Access values empty for now and set them in step 2.
2. Continue from step 2 of *By hand* below.
3. Open `/admin` and use the **Setup** checklist. It shows which remaining step is missing and whether real mail has arrived or gone out.

## By hand

1. `npx wrangler r2 bucket create cfw-mailbox`, then `pnpm run deploy`.
2. **Protect it with Access.** Enable [one-click Access](https://developers.cloudflare.com/changelog/post/2025-10-03-one-click-access-for-workers/) on the Worker, then set the secrets `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` (`npx wrangler secret put ACCESS_AUD`, or in the dashboard) from the values it shows. Until both are set, the API refuses every request.
3. Set the secret `ADMIN_EMAILS` to the people who bootstrap administration (comma-separated), and `ENCRYPTION_KEY` to a long random string (`openssl rand -base64 32`). It encrypts the AI provider keys people save and seals the webhook signing secrets; without it the AI Assistant only offers Workers AI and webhooks can't be created. Changing it later makes saved keys and webhook secrets unreadable, and people are asked to enter them again (rotate each webhook's secret). Administrators are global: they manage every domain, mailbox and member. `ADMIN_EMAILS` is the bootstrap and the app cannot revoke it; an existing administrator can grant or revoke additional administrators in `/admin` → **People**. A mailbox owner can manage that mailbox's members in Settings, and an administrator can rename a mailbox in *Manage mailboxes*.
4. Optional: to use the [MCP endpoint](mcp.md) from a command-line AI client, create an API token in **Advanced → API tokens** and give clients the bearer token. If Access protects the app, the client also needs an Access service token and a **Service Auth** policy for it, because Access checks the request first. The legacy `MCP_TOKEN` (with `MCP_USER_EMAIL`) still works for older clients, but API tokens are preferred because they carry scopes and mailboxes. Leave both unset to disable token access.
5. Optional: to offer Open Tracking, set `TRACKING_SECRET` (any long random string) and follow [Open tracking and Access](#open-tracking-and-access) below.
6. Only if you're migrating from agentic-inbox: set `IMPORT_TOKEN` to at least 32 random characters (`openssl rand -hex 32`). It enables `/internal/import`, which can create mailboxes and write mail into any of them. Leave it unset otherwise, and delete it once the migration is done.
7. For each domain, enable **Email Routing** and add a catch-all rule that sends to this Worker. Mail to addresses that have no mailbox is rejected. If you give a domain a **catch-all mailbox** in *Manage mailboxes*, unknown addresses on it are delivered there instead; add the aliases you need on the same page.
8. Enable **Email Service** sending for each domain (`npx wrangler email sending enable example.com`). Until a domain is onboarded, sending from it fails with a message saying so, and the draft stays in Drafts. *Manage mailboxes* shows a health strip for each domain: **Receiving** and **Sending** turn green only after a real message has arrived or gone out, so they confirm the whole path rather than just the settings.
9. Optional but recommended: create the delivery-events queue and its dead-letter queue, then subscribe your sending domains. See [Delivery events](#delivery-events). Without it, the app still records its own sends, delivery reports, opens, clicks and attachment downloads, but it does not hear the provider's `delivered`, `bounced`, `failed`, `rejected` or `complained` events.

`.dev.vars.example` lists the secrets. Workers Builds and the Deploy button keep redeploying from your repository's default branch.

## Updating

A fork does not follow upstream on its own: the Deploy button and Workers Builds redeploy **your** default branch, so an install that never syncs stays on the release it started with. Sync the fork (GitHub's **Sync fork** button, or `gh repo sync <you>/cfw-mailbox --source Prastavna/cfw-mailbox`), then:

```bash
git pull
pnpm install
pnpm run deploy
```

Database changes are forward-only and apply themselves the first time each Durable Object is used, so a normal update needs no migration command. Two things to know:

- **`wrangler.jsonc` is part of the update.** A release that adds a Durable Object class changes the `migrations` list there; deploy the code and the config together. Taking one without the other fails at deploy time rather than later.
- **Downgrading is not supported.** A migration that has run cannot be undone; restore from a backup instead ([Backups and export](#backups-and-export)).

Releases are tagged `v<version>`, and the tag matches `package.json`, `shared/version.ts` and the newest `CHANGELOG.md` heading. `CHANGELOG.md` says what changed. A release whose body contains the invisible `<a name="cfw-mailbox:security"></a>` anchor is an **advisory** — a security fix, or a way mail could be lost — and gets a red dot and a warning in the panel, so use it sparingly. (GitHub strips HTML comments from rendered notes, so the anchor is used rather than a comment.)

## Update check

`/api/health` reports the running `version`, and Advanced → **Update** (administrators only) shows it beside the latest [GitHub release](https://github.com/Prastavna/cfw-mailbox/releases). When a newer release exists, a dot appears beside Advanced in the sidebar; opening the page clears it for that release, whether or not you update.

The check is the only request the app makes for itself. It runs when an administrator loads the app and the cached answer is older than six hours, sends nothing but `User-Agent: cfw-mailbox/<version>`, and stores the answer in the registry Durable Object so every page load does not ask again. **Check again** skips the cache and asks GitHub now. Set `UPDATE_CHECK` to `off` in `wrangler.jsonc` to disable it and make no request at all; the panel then just shows the running version.

A failed check is quiet: the page says the running version and offers to try again. It never blocks anything, and a failure is retried after ten minutes. A repository with no published release is not a failure — the panel says so and waits.

## Delivery events

The Worker can record what the sending provider reports about each outbound
message. The events go into the mailbox's delivery ledger, so Sent shows
**Delivered**, **Bounced**, **Failed**, **Rejected** and **Marked as spam** with
a time and the recipient the report names.

The Worker consumes the queue declared in `wrangler.jsonc`:

```jsonc
"queues": {
  "consumers": [
    { "queue": "cfw-mailbox-email-events", "max_batch_size": 20,
      "max_retries": 5, "dead_letter_queue": "cfw-mailbox-email-events-dlq" }
  ]
}
```

The same `queues` block also declares the inbound repair queue: a producer
binding `INBOUND_REPAIR`, its consumer and a consumer for its dead-letter queue
(`cfw-mailbox-inbound-repair` and `cfw-mailbox-inbound-repair-dlq`). Inbound
mail that reaches R2 but cannot be filed goes there instead of being bounced
back to the sender for a retry; see [How it works](architecture.md). Remove the
producer binding to keep sender retries only. `scripts/setup-queues.mjs`
creates these queues too.

The events entry names the queue the Worker's `queue()` handler reads. There is no
`EMAIL_EVENTS` Env binding and no producer binding for it: the sending domains publish
to the queue through their Email Service subscription, not through the Worker.

The deployment needs one queue, one dead-letter queue and one event
subscription:

1. **Queues are automatic.** `pnpm run deploy` runs `scripts/setup-queues.mjs`
   before `wrangler deploy` and creates both queues if they are missing. The
   Deploy to Cloudflare button also provisions Queues. If you deploy with
   `wrangler deploy` directly, run `pnpm run setup:queues` once first. Set
   `SKIP_QUEUE_SETUP=1` when another process owns the queues.
2. In **Email Service**, open each sending domain and add an event
   subscription that publishes to `cfw-mailbox-email-events`. Subscribe these
   events:
   - `message.delivered`
   - `message.bounced`
   - `message.failed`
   - `message.rejected`
   - `message.complained`
   - `message.deferred` (optional; the app records it as a temporary bounce)
3. Deploy the Worker. The `queues.consumers` entry must match the queue name.
   A fork that predates the entry must sync before it deploys.

The deployment owns the queues; the deploy creates them, and the app can create
the subscriptions with the operator token. Neither is repository state. Each
event carries a provider message ID; the
registry's `provider_messages` map turns it into the mailbox and the sent copy,
and the Worker writes one ledger row. A repeated event is ignored by its dedupe
key, so redelivery does not double-count. The map keeps a row for 30 days, and
delivery events are pruned after 180 days.

The queue is in your own account, and the Worker consumes from it. Event
subscriptions are normally configured in the dashboard. The app can also create
them for you:

1. Create a Cloudflare API token with **Queues Write** and **Zone Read**.
2. Set `EVENTS_SETUP_TOKEN` to that token and `CLOUDFLARE_ACCOUNT_ID` to the
   account ID.
3. Open **Manage mailboxes → Delivery events** and click **Subscribe sending
   domains**.

The action creates one subscription per domain in the directory, using the
domain's Cloudflare zone (the parent zone for a sending subdomain). Running it
again enables a disabled subscription or adds a missing event. Deleting a domain
removes its subscription, so no orphan stays in the account. It sends only
domain names, zone IDs, the queue ID and the subscription body to
`api.cloudflare.com`; it never sends mail or the token to the browser. Without
the two secrets the button stays disabled, and the dashboard remains the way to
subscribe.

If you do not subscribe, the ledger still has the app's own `queued` and `sent`
rows, inbound delivery reports, opens, clicks and attachment downloads. Provider
confirmations are then missing, and the delivery status stays at **Sent**.

## Plans and cost

| What | Plan | Cost |
|---|---|---|
| Worker, Durable Objects (SQLite), Email Routing | Workers Free | Free within the daily limits; a busy mailbox needs Workers Paid |
| Sending to arbitrary recipients | Workers Paid | From $5 a month; 3,000 outbound emails included, then $0.35 per 1,000 |
| Sending only to verified destinations | Workers Free | Free, with the Free plan's limits |
| R2 storage | R2 | Free tier, then usage-based |
| Workers AI (one AI Assistant provider) | Workers AI | Free allocation, then usage-based |
| Cloudflare Access | Cloudflare One | Free for small teams, then plan-based |
| Email Service delivery events | Queue (Free or Paid) | Free tier includes 10,000 queue operations a day; Paid is usage-based |

Prices change. Check the Cloudflare pricing pages before you commit to a plan.
The app itself adds no paid service and no second host.

## Browser support

The app targets the current and previous major versions of Chrome, Edge,
Firefox and Safari. Chrome and Edge can install it as an app; on iPhone and iPad,
use **Share → Add to Home Screen**. Notifications on iPhone and iPad need iOS
16.4 or later and the installed app. Internet Explorer is not supported.

The automated end-to-end suite runs on Chromium. Firefox and Safari are
supported for reading, writing and the rest of the interface, but the release
checks do not drive them.

Behind Cloudflare Access, Android may offer **Add to Home screen → Create
shortcut** instead of a standalone install. The WebAPK minting service cannot
reach a protected start page. The shortcut opens the same app, and
notifications and offline mail still work.

## Limits

| What | Limit |
|---|---|
| Incoming message | 25 MiB (Email Routing's cap); larger mail is rejected |
| Import file | 2 GB; a ZIP is capped at 64 MB and a message inside it at 25 MB |
| Import part | 10 MB per PUT, 10,000 parts; the browser sends 8 MB parts |
| Outgoing message | 50 recipients, 32 attachments, 25 MB (Email Service) |
| API requests | 600 a minute per user |
| Sends, uploads, exports and MCP send tools | 30 a minute per user |
| AI Assistant requests | 20 a minute per user |
| Open Tracking pixel and link-click fetches | 120 a minute per IP |
| JSON request body | 1 MiB (a draft's HTML is capped at 300 KB) |
| Mailbox database | about 9 GiB of the Durable Object's 10 GB; past that, new mail is bounced with "Mailbox is full" |

New-mail notifications need no setup: the Worker makes its own VAPID keys and calls the browsers' push services (Google, Mozilla, Apple, Microsoft) directly. If Cloudflare Access protects the app, keep `/sw.js` and `/manifest.webmanifest` behind it like the rest; the browser fetches both with the Access cookie.

Request budgets use the [Workers rate limiting binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/): they're counted per Cloudflare location and approximate, a guard against runaway scripts rather than a quota. Change them under `ratelimits` in `wrangler.jsonc`. Attachments and raw messages live in R2 and don't count towards the database size; Settings → General shows both.

Import uploads use R2's multipart API: the browser sends 8 MB parts to the Worker (at most 10 MB each), and the Worker hands them to R2 without buffering the whole file. A file can be 2 GB and 10,000 parts. A ZIP is different: it is read whole into the Worker to inflate one `.eml` at a time, so it is capped at 64 MB to stay inside the Worker's 128 MB memory. The uploaded file is deleted when the import finishes, fails or is cancelled. A job reads about 20 messages or 4 MiB per alarm run and continues on the next, so a large mbox doesn't hold a request open; pause, resume and cancel take effect between messages. Imported messages still count towards the mailbox database and R2 storage, and a full mailbox stops the job with an error rather than dropping mail silently.

## Open tracking and Access

Set `TRACKING_SECRET` (`openssl rand -base64 32`) to enable Open Tracking; without it the extension stays off everywhere. [How it works](architecture.md#open-tracking) covers the pixel and what is recorded. `APP_ORIGIN` is optional and defaults to the origin of the request that sent the message. `TRACK_BY_DEFAULT_DOMAINS` is optional: a comma-separated list of domains (apex and subdomains) whose new messages start with tracking on; the sender can still turn it off for a message.

The pixel must be reachable by recipients' mail clients, which cannot sign in:

- If Access protects the app, add a **Bypass** policy for `/t/*` and `/c/*` on the same hostname. Verify that your Access setup allows path-scoped applications (one-click Access may not). If it doesn't, use a custom domain and keep the rest of the app protected.
- Free **Bot Fight Mode** applies to all traffic and cannot be path-exempted with a WAF Skip rule. Disable it for this zone, or use **Super Bot Fight Mode** with a custom rule that Skips `/t`.
- Use the app's own domain for the pixel. A generic Cloudflare-provided hostname is less trusted and is more likely to be blocked by corporate mail gateways.

Opens are approximate: Apple Mail Privacy Protection and Gmail's image proxy may fetch the image on delivery, and many clients block remote images. No IP address or user agent is stored; the mailbox keeps aggregate timestamps and a count, deleted with the message.

## Backups and export

- **Download all mail** (Settings → General) streams the whole mailbox as an [mboxrd](https://en.wikipedia.org/wiki/Mbox) file that Thunderbird, Apple Mail and most migration tools import. Received mail is exported byte for byte. Mail sent from here uses the rebuilt copy stored after send; Email Service still does not return the original message, so an older sent message is rebuilt at export. Each message carries an `X-Mailbox-Labels` header. Unsent drafts are left out. The list's **More actions** menu exports only the selected conversations, as an mbox or as a ZIP of `.eml` files, and a message's own menu downloads just that `.eml`.
- **R2** keeps the original `.eml` of every received message under `mailboxes/<id>/messages/`. Turn on [bucket locks](https://developers.cloudflare.com/r2/buckets/bucket-locks/) if you want deletions to be impossible for a retention period.
- **The directory** (domains, mailboxes, aliases, members and webhook endpoints) downloads as one JSON file from *Manage mailboxes* → **Backup and restore**. Restoring merges and never overwrites; a dry run first reports what it would add. It is configuration only: keep mbox exports for the mail, and note that webhook secrets need the same `ENCRYPTION_KEY` to work after a restore.
- **Mailbox snapshots** are automatic. The Worker wakes once an hour and takes the day's snapshots in the UTC hour selected in **Advanced → Backups**, which also sets how many successful snapshots to keep (14 by default). The registry alarm writes them one at a time and stores a manifest plus an mbox under `backups/<mailbox>/<backup>/`. The mbox covers messages at or below the newest rowid when the snapshot starts, so mail that arrives during the write is not half-captured. The manifest includes each person's writing identity (signature, default From and alias identities). *Manage mailboxes* → open a mailbox → **Back up now** queues one manually, **Download** gives a ZIP for off-site storage, and **Restore** merges missing mail back without deleting newer mail and reapplies settings, labels, filters, blocked senders, contacts and identities. A restore is additive: it does not rewind the read, star or label state of messages that already exist, and it never deletes newer mail. Snapshots exclude unsent drafts. The schedule and retention no longer need a code change; only the cron expression itself (`triggers.crons` in `wrangler.jsonc`) is deployment configuration.
- **Durable Objects** (the mailbox databases) also have Cloudflare's [point-in-time recovery](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#pitr-point-in-time-recovery-api) for the last 30 days. There is no dashboard or Wrangler restore command for this: it is a storage API (`getBookmarkForTime()`, `onNextSessionRestoreBookmark()`, then restart the object) that has to be called from inside the Durable Object, and it restores the SQLite rows only — not the R2 objects that hold raw messages, large bodies and attachments. Treat it as a last resort for database corruption, and use mailbox snapshots for mail-level recovery. If you expose PITR yourself, keep an operator-only code path and record who used it.
- **Deleting a mailbox is permanent.** Removing it on *Manage mailboxes* clears the directory entry immediately and leaves a tombstone in the registry. The registry's alarm then erases the mailbox's database and every R2 object under `mailboxes/<id>/`, `imports/<id>/` and `backups/<id>/`; a failed attempt is retried with backoff until it succeeds. Export first if you may want the mail back.
