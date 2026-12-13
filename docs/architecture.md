# How it works

## How receiving works

1. Email Routing calls the Worker's `email()` handler. Unknown recipients and messages over 25 MiB are rejected.
2. The Worker parses the message with `postal-mime` and puts the raw `.eml`, the attachments and any HTML body over 256 KB into R2 under `mailboxes/<id>/messages/<messageId>/`.
3. The mailbox Durable Object stores the message in one transaction. A redelivery is skipped when both the Message-ID and the content hash match, so a distinct message that reuses a Message-ID is still stored. It finds the thread (by `In-Reply-To`/`References`, then by a reply arriving before its parent, then by a `Re:` subject within 30 days), labels it `INBOX` + `UNREAD`, runs your filters, and notifies connected browsers. The vacation responder answers afterwards, if it's on. Before filtering, it also checks the sender: blocked addresses and domains, and messages whose `Authentication-Results` fail (DMARC failed, or SPF failed with no DKIM), are filed as `SPAM` and recorded in `spam_signals` for the warning banner. Only the `Authentication-Results` header whose authserv-id matches Cloudflare's (`mx.cloudflare.net`) counts, because a sender can write its own header. When the Screener is on, a first-contact message is filed as `SCREENER` instead of `INBOX` at the same point, before filters.
4. The raw `.eml` is written to R2 before anything else. If that fails, the error is rethrown and Email Routing reports a temporary failure, so the sender retries. If storing fails after it, the attachment and HTML uploads are removed and the message goes to the `cfw-mailbox-inbound-repair` queue, and the delivery is accepted. The queue consumer files it through the same code path (`ingestRaw`), with backoff; Message-ID and content-hash deduplication make a redelivery or replay harmless. When retries run out, the dead-letter consumer parks the job in the registry's `inbound_repairs` table, and Admin → Operations lists it with **Replay** and **Discard**. Unknown recipients and a full mailbox are still refused during the SMTP session. Without the `INBOUND_REPAIR` producer binding, a failed store removes the raw copy too and rethrows, leaving the retry to the sender.

To try it locally while `pnpm dev` runs, post a raw message to the local email endpoint:

```bash
curl -X POST "localhost:5173/cdn-cgi/handler/email?from=alice@sender.test&to=hello@example.com" \
  --data-binary $'From: alice@sender.test\r\nTo: hello@example.com\r\nSubject: Hi\r\n\r\nHello!\r\n'
```

## Plus addressing and reply webhooks

Mail to `user+tag@domain` is filed under `user@domain`. If `REPLY_WEBHOOK_URL` is set, the Worker also POSTs each tagged message as JSON (tag, message ID, sender, recipients, subject, text and base64 attachments) to that URL, with `Authorization: Bearer $REPLY_WEBHOOK_SECRET` when the secret is set. This lets another service match a reply to whatever sent it. The webhook is best-effort: it is tried twice, failures are logged and never bounce or drop the mail, and redeliveries are forwarded too so the receiver can deduplicate. Leave `REPLY_WEBHOOK_URL` unset to disable it.

## Aliases and catch-all

The directory (`RegistryDO`) decides where an address goes before the mailbox sees the message: an exact mailbox, then an alias (`aliases`), then the domain's optional catch-all mailbox (`domains.catch_all_mailbox_id`). A plus tag is stripped first, so `user+tag@` and `user@` route the same way. Only a domain this deployment serves can carry an alias or a catch-all; a catch-all must be a mailbox on that domain. Deleting a mailbox deletes its aliases and clears any catch-all pointing at it. The envelope address (without the tag) is stored as `messages.delivered_to`, which the composer uses to start a reply from the alias the mail was delivered to; the send path re-checks that a draft's From is the mailbox's own address or one of its aliases. An alias can carry its own display name (`aliases.display_name`, edited in *Manage mailboxes*); mail sent from it uses that name, and an empty name falls back to the mailbox's name. The reply default and the send path both pick the name up from the directory, so renaming an alias changes later sends without touching saved drafts.

Writing identity beyond the display name is per person: mailbox migration v31 adds `user_identity`, keyed by normalized email. A row holds a signature, a default From and `aliasIdentities` (an alias address mapped to an optional signature and Reply-To). `MailboxSettings` keeps the mailbox-wide values as the fallback, so a person with no row, or a damaged row, gets the mailbox identity and existing mailboxes keep their behaviour. A reply still follows `delivered_to`, so it answers from the address that was written to. The composer applies signatures client-side (the person's signature is the fallback); `createDraft` applies the person's `defaultFrom` when no From is given; and `deliver` re-reads the alias's Reply-To at send time, adds it to the outgoing message and stores it on the Sent copy. Removing an alias calls `forgetAlias` in every identity row, so a stale signature can't attach itself to a later alias with the same address.

## Contact groups

A group is a name in `contact_groups` plus addresses in `contact_group_members`; members need not be saved contacts, and a saved contact is not changed when a group is deleted. The composer loads a summary when its name is typed, then fetches the member list only when the group is chosen, so a large address book doesn't ship with every suggestion. Members become ordinary `to` chips, which is why the 50-recipient send limit and address validation still apply. The vCard writer puts a contact's groups in `CATEGORIES`, and the importer turns `CATEGORIES` into groups (merging by name); a mailbox snapshot keeps them in the manifest's optional `groups` array, so older snapshots still restore.

## Screener

The Screener is an opt-in setting (`MailboxSettings.screener`, off by default). When it is on, `MailboxDO.ingest` judges a new message after the Spam check and before filters. `shouldScreen` asks whether the sender is **known**; an unknown sender's message loses `INBOX` and gains `SCREENER` (keeping `UNREAD`), so it produces no notification and no push. Filters still run, so one that trashes or archives the message has the last word.

A sender is known when any of these is true:

- they are the mailbox's own address or one of its aliases (`Mailbox.aliases`);
- their address is in `address_book_emails` (a saved contact);
- `contacts.sent_count` is above zero, meaning this mailbox has written to them;
- `screener_senders` has a verdict for them (allowed or blocked);
- the mailbox already has a message from them outside `SCREENER`, so an existing thread passes and mail whose only history is screened stays screened;
- `RegistryDO.resolveAddress` finds a local mailbox for them, so local mail is never screened;
- the message is automated (`Precedence: bulk`, `List-Id`, `List-Unsubscribe`, `Auto-Submitted`, a no-reply sender or a delivery report), so newsletters and bounces never wait.

`SCREENER` is a system label. `hiddenLabelsFor` hides it from Inbox, Starred, Important, Sent, All Mail, user labels, search and every other folder except the Screener itself; Spam also hides it, while Trash still shows everything trashed. `listLabels` and the thread queries use the same rule, so screened mail is counted only under Screener. Search leaves it out by default and `in:screener` asks for it. A `message.received` webhook still fires for screened mail, with `SCREENER` in `data.labels` and `folder: "screener"`; a blocked sender still emits nothing.

`POST /screener/:sender` writes a row to `screener_senders` and moves every Screener message from that address. `allow` removes any blocked-sender entry and adds `INBOX`; `block` adds the address to `blocked_senders` and adds `SPAM`, so later mail follows the ordinary blocked-sender path. Turning the setting on or off never moves existing mail.

## Filters, forwarding and never-spam

Filters still run after the Spam judgement and first-contact screening. Two actions are special. **Never send it to Spam** runs first: when the message was filed as Spam because its authentication failed, a matching never-spam filter deletes the `SPAM` label and adds `INBOX` before screening and the remaining filters. It never overrides an explicit blocked sender, which stays in Spam and stays unannounced. The warning banner still shows the authentication result, because the mail really did fail its checks.

**Forward a copy to** collects the address while the message is stored, then sends after the transaction commits. The copy goes out from the mailbox's own address with `Fwd: <subject>`, the original text or HTML, and its attachments, using the same Email Service path as any other message. It is best-effort: a failure is logged and never fails delivery. At most five copies go out per message, duplicates are removed, and a target that resolves to a local mailbox is skipped so a forwarding rule cannot loop through this deployment. Applying a filter to existing mail changes labels only; it never forwards old mail.

**Assign to** fills `threads.assigned_to` when the conversation has no owner yet. A reply must not steal work from the person already on it, so an owned conversation is left alone, and filters run in `position` order with the first matching assignment winning. The assignment happens inside the ingest transaction. After it commits, the new owner gets the ordinary `thread.assigned` event and push, and is left out of the new-mail push so one message doesn't buzz twice. Screened mail is assigned silently, because the Screener keeps first contact quiet until somebody allows the sender. Applying the filter to existing mail assigns only unowned conversations and never sends a backfill notification.

Every rule carries `enabled` and `position`. `PATCH /filters/:id` edits the query, the actions or the pause state; `POST /filters/reorder` takes every current ID once and renumbers them, so two tabs can't leave duplicate order values. `applyFilters` and `applyNeverSpam` read only enabled rules in position order; a paused rule stays in the settings list and in snapshots. Migration v27 moved existing rules onto `position` in their original creation order.

**Test** compiles the same query and counts distinct threads that are not in Trash, Spam, Drafts or the outbox, capped at the batch limit, returning up to three subjects. It reads only; nothing is labelled or assigned until the filter is saved.

## Nested labels

A user label name may contain `/`, up to three segments. `createLabel` validates each segment (empty, reserved or too-deep paths are refused) and creates any missing parents, so `Work/Clients` always has a `Work` row to sit under. `listLabels` returns the direct counts plus `rollupTotal`/`rollupUnread`: the distinct conversations carrying the label or any label whose name starts with `label.name + "/"`. The sidebar indents by depth and shows the roll-up count on a parent, so a thread labelled `Work` and one labelled `Work/Clients` count once in `Work`. Search still matches the full path exactly; `label:Work` does not silently include `Work/Clients`.

Renaming a label renames its whole subtree in one transaction, keeping each child's tail, and refuses if any new name would collide. Deleting a label deletes the subtree's `message_labels` and `thread_labels` rows and then the labels themselves; conversations and filters are otherwise untouched (a filter whose label vanishes keeps its other actions). Old snapshots and mbox imports work unchanged: label names are just strings, and imported names with slashes are created with their parents.

## Mail merge

A merge is a row in `mail_merges` (subject and body template, From, creator) plus one `mail_merge_recipients` row per address. Nothing is sent when the request returns: the alarm creates a message for five recipients at a time (`MERGE_BATCH`), hands each to the ordinary `deliver` path (so aliases, Reply-To, the Sent copy, retries and the delivery ledger all behave normally), then re-arms 30 seconds later (`MERGE_INTERVAL_MS`). A small list finishes in the first request because the same batch runs immediately on creation.

The template is filled with `shared/merge.ts`: `{{name}}`, `{{first}}`, `{{email}}` and `{{company}}`. Values are HTML-escaped in the body, so a contact name can't inject markup; `{{company}}` comes from the saved contact at creation time. Recipient status is computed from the message behind it (SENT, OUTBOX, or failed/draft), not stored twice, so a retry that later succeeds is reported correctly. Cancelling sets `cancelled_at` and deletes messages that haven't been handed to Email Service; messages already sent are untouched. Each copy is its own conversation under Sent.

## Retention and Trash cleanup

A mailbox can clean itself up by age. The policy is `MailboxSettings.retention`, stored with the other settings and restored from a snapshot: whether it is on, an archive age, a trash age, and whether starred conversations are exempt. Enabling or changing it only schedules the next pass a day out; **Clean up now** forces one immediately.

The daily pass rides the mailbox's own alarm, so it needs no cron entry and no work from the registry. `runRetention` looks at `threads.last_message_at`, not the age of individual messages, so an active conversation is never cut in half. It ignores conversations already in Trash, Spam, the Screener or Snoozed, threads made only of drafts or outbox messages, and, unless the policy says otherwise, starred conversations. Trash is applied first to the oldest conversations; the archive pass then covers the range between the archive age and the trash age, which is why the settings refuse a trash age shorter than the archive age. Archiving removes `INBOX`; moving to Trash adds `TRASH` and removes `INBOX`, so the existing 30-day purge does the actual deletion and the move is recoverable. Both go through `modifyThreads`, so open tabs are told and label counts stay correct.

A pass is bounded: up to five batches of 500 conversations. When work remains it sets `retention_pending` and re-arms the alarm a minute later, so a large mailbox drains steadily without one alarm running for minutes. The timestamps live in the `settings` table under `retention_last_run` and `retention_pending` but are filtered out of `getSettings`. Preview runs the same selection queries, sums the messages and bytes behind the matches, and returns up to three subjects; it changes nothing. Manual runs are recorded in the activity log as `mailbox.retention`.

## Importing old mail

An import is a row in `imports` (mailbox migration v18) plus a file in R2 under `imports/<mailbox>/<import>/<name>`. The browser asks the API for a job, R2 multipart uploads the file 8 MB at a time (at most 10 MB per part, 2 GB per file), and `complete` changes the row to `queued` and arms the mailbox alarm. `pause`, `resume` and `cancel` only change the row; `cancel` also aborts the multipart upload and deletes the object, and a job that finishes or fails drops its uploaded file because every message keeps its own raw copy.

`MailboxDO.alarm()` calls `processImportBatch()` before re-arming. One run handles at most about 20 messages or 4 MiB of source, then `cursor` records where to continue: a byte offset for an mbox or .eml, an entry index for a ZIP. The row's counters are written after every message, so progress survives an interrupted run and pause takes effect at the next message. A job with status `queued` or `running` makes `scheduleAlarm()` set the alarm for now; `paused`, `done`, `failed` and `cancelled` don't.

For an mbox, `nextMboxMessage()` reads a window from the cursor, finds the next line that starts `From `, and returns the bytes before it together with the offset of the message after it. A window is extended for long messages; a message that grows past the 25 MB cap is skipped by scanning forward for the next boundary instead of being buffered. `prepareMboxMessage()` removes the separator line and undoes mboxrd quoting (one `>` before `From `). A `.eml` is one message. A `.zip` is read whole (64 MB cap, to stay inside a Worker's memory); its central directory is parsed directly and only the current entry is inflated with `fflate`, so entries are handled one at a time. Directory entries, non-`.eml` names, parent-traversal paths and encrypted entries are counted as skipped; an entry that fails to inflate counts as failed and the rest continue.

Each message is parsed with `postal-mime` and stored through `importMessage`, which skips filters, the Screener, vacation replies, push and webhooks. The stored ID is `imp_` plus a truncated SHA-256 of the Message-ID (or of the bytes when there is no Message-ID), and an existing Message-ID is checked first, so a re-run is a no-op. Imports keep Message-ID deduplication and do not use the inbound content-hash rule, because a repeated import must add nothing. `Date` is clamped like inbound mail and also used as `received_at`, which keeps old conversations in their original order. Labels come from `X-Gmail-Labels`/`X-Mailbox-Labels` and the mbox status flags; unknown names become user labels, and reserved system names are ignored. Threading deliberately turns off `findThreads`' `Re:` subject fallback because old mail's subjects collide too often.

## Reading a conversation

`MailboxDO.getThread` returns the newest 50 messages of a conversation, oldest first, plus an `earlierCursor` for the page before it. The query uses `(sent_at, received_at, id)` as a keyset, so loading earlier pages stays an index scan and never loads a thousand bodies (or their R2 HTML) into one request. The reader shows **Load earlier messages** while a cursor remains. Attachments are fetched only for the messages in the page.

## Calendar invitations

`shared/ics.ts` unfolds an iCalendar attachment, reads every `VEVENT`, and converts `DTSTART`/`DTEND` to the reader's own clock. `Z` times are UTC, `VALUE=DATE` is an all-day local date, floating times stay on the wall clock, `DURATION` fills in a missing end, and `TZID` is resolved with `Intl` so daylight-saving changes and `Tzfile`-style zone paths behave. A basic `RRULE` (`DAILY`, `WEEKLY`, `MONTHLY`, `YEARLY`, with `INTERVAL`, `COUNT`, `UNTIL` and weekly `BYDAY`) expands at most 20 occurrences, and a cancelled exception marks its occurrence. The reader fetches the file through the attachment preview endpoint (or the download endpoint for `application/ics`) and shows a card only when `DTSTART` is present. `calendarEventFromInvite` maps the first occurrence to the personal Calendar extension with the invite's `uid`, so adding the same invitation twice is refused, and puts the location, organizer and description in the note. Cancelled invitations are marked and cannot be added. The calendar model has no recurrence field, so only one occurrence is saved.

**Accept**, **Maybe** and **Decline** are ordinary replies prepared by the composer. `buildInviteReply` writes a `METHOD:REPLY` calendar file with the original `UID`, `SEQUENCE`, organizer and an `ATTENDEE` `PARTSTAT`, and the composer uploads it as `invite.ics` after the draft is first saved (a `GeneratedAttachment`). The reply goes to the organizer when the invitation names one, and falls back to the sender. Nothing is sent until the person presses Send, so the response can carry a note.

## Team triage

Migration v23 adds `threads.assigned_to`, `assigned_at` and `assigned_by`, plus a `thread_notes` table. Migration v24 adds `thread_notes.mentions` for the people named with `@`. Assignment is one member per conversation and survives new messages, because it lives on the thread rather than on a message. `POST /threads/:id/assign` checks the target against `RegistryDO.listMembers`: the caller can always take a conversation themselves (an administrator can open a mailbox without a membership row), anyone else must be a member or owner, and a viewer is refused. Removing a member, demoting them to viewer, or deleting the mailbox clears their assignments so work never points at someone who cannot see it; the same changes drop them from any filter's `assignTo`, so new mail stops being routed to them.

`GET /threads?label=ASSIGNED` selects threads whose assignee is the caller; `assigned:me`, `assigned:none`, `assigned:any` and `assigned:<address>` are search terms compiled against the thread, so they work with every other operator. The list summary carries `assignedTo` and the row shows the assignee's initial.

Notes are plain text in `thread_notes`, ordered oldest first and returned with `ThreadDetail.notes`; the API caps each note at 4000 characters and each conversation at 200 notes. A note also carries `mentions`: the addresses its writer picked with `@`, at most 20, stored apart from the body so editing the text cannot change who was notified. Only an owner, a member or an administrator may be mentioned; a viewer can't see notes, so naming one is a `400`. Owners and members can read and write notes; the API returns an empty `notes` list to a viewer. Deleting needs the author or an owner (`forbidden` otherwise). Notes are not mail: they are not searched, not exported in mbox or `.eml`, and not part of a mailbox snapshot. Deleting the last message of a thread removes its notes with the thread, explicitly, because foreign keys may not be enforced.

Assigning a conversation is recorded in the audit log as `thread.assigned`, with the conversation ID as the target and `{mailboxId, to}` as the detail; notes are not audited.

## Administrators and mailbox members

Registry migration v14 adds the `admins` table. `isAdminEmail` treats an address as an administrator when it is in `ADMIN_EMAILS` or in that table, so the environment list remains the bootstrap and the app has no route to revoke it. `POST` and `DELETE /api/admin/users/:email/admin` add and remove registry rows; the People list marks a bootstrap entry and hides its revoke button. Administrators are global: `roleFor` returns an owner-like role for them on every mailbox, so they manage every domain, mailbox and member.

`GET /api/admin/users` builds the directory view from mailbox memberships, the admin tables, active API tokens, personal extension settings and push subscriptions, so an operator can see who exists without listing each mailbox. It never includes mail or secrets.

A mailbox owner reaches the same membership rules from the mailbox side: `PUT` and `DELETE /api/mailboxes/:id/members/:email` accept the caller when `role` is `owner` or the caller is an administrator. `assertKeepsAnOwner` refuses a change that would leave the mailbox with no owner (`409`). Demoting someone to viewer clears that person's assignments and filter routing, and removing a member also cancels their queued sends and disconnects their sockets. A mailbox display name is set with `PATCH /api/admin/mailboxes/:id`; the send path and the mailbox list read it from the registry.

## How sending works

1. A draft is a message with the `DRAFT` label, saved as you type. Every save bumps its `version`, and a save carrying an older version is refused, so two open tabs can't overwrite each other. A reply or forward joins the original's thread and records `In-Reply-To`/`References`; a forward also copies the original's attachments. The quoted text is kept out of the editor and appended as one block marked `gmail_quote`, so it folds away in Gmail and here.
2. **Send** moves the draft to `OUTBOX` and sets a Durable Object alarm for the end of the undo window (5–30 seconds, or off, in Settings). **Undo** moves it back to Drafts if it hasn't gone yet.
3. When the alarm fires, the mailbox hands the message to Cloudflare Email Service (`env.EMAIL.send`), from the mailbox's address and display name. On success it becomes `SENT` in the same thread, with the Message-ID Email Service returned, so replies to it thread correctly. Email Service does not return the message it built, so the Worker rebuilds the raw MIME copy from what it sent and stores it in R2 for **Show original** and raw download. A send from an older version may have no raw copy; `/eml` rebuilds it.
4. If Email Service refuses the message (unverified sender, suppressed recipient, too large…), it goes back to Drafts with the reason, and open tabs show it. Temporary failures (rate limits, delivery errors) are retried after 1, 5 and 15 minutes.

Limits follow Email Service: 50 recipients, 32 attachments and 25 MB per message.

A caller that supplies an `Idempotency-Key` (HTTP) or `idempotencyKey` (MCP) gets one send per key. The mailbox reserves the key in its SQLite database before sending, stores the response, and returns that response to a retry. An in-flight reservation answers `409`; a refused send releases the key so a corrected retry can go out. Reservations expire after 15 minutes and finished answers after 24 hours.

A send by an API token goes through the same path, with one guard in front of it (`workers/mailbox/agent-send.ts`): if the mailbox's `agentSend` is `draft_only` it is refused; if it is `approve` and any recipient is outside `allowedRecipients`, the draft stays a draft and an `approvals` row is written instead of an `OUTBOX` label. A person approves it later, which calls the same send path. Approving re-checks the draft version and the attachment IDs inside the transaction that moves the draft to the Outbox, so a save that interleaves after the preview gets `409` and nothing is sent. Approvals live in the mailbox's SQLite database and mirror the draft (editing one edits the draft), so there is no second copy to drift.

Delivery is **at least once**, not exactly once. The Durable Object leases an Outbox row, hands it to Email Service, then commits `SENT`. If the object crashes after Email Service accepts the message but before that commit, the lease expires and the alarm sends it again. Email Service has no idempotency key for `send()`, so the app cannot prevent this rare duplicate. A receiver should treat a repeated message as possible. `Idempotency-Key` protects the HTTP and MCP request, not the provider handoff.

## Open tracking

Open Tracking is an optional per-user extension, off until someone turns it on. When a draft has tracking on, `buildEmail` adds a 1×1 image to the HTML part at send time only, pointing at `/t/<mailbox>/<message>.<signature>.gif`. The public route checks an HMAC before touching the mailbox, returns the same image for invalid tokens, and records the first/last fetch and a count in the mailbox's Durable Object. Stored drafts, thread HTML and mbox exports never contain the pixel, and the plain-text part is untouched. The signature is derived from `TRACKING_SECRET`; rotating it stops opens being recorded for mail that was already sent. A deployment can set `TRACK_BY_DEFAULT_DOMAINS` so new messages from those domains (apex and subdomains) start tracked; an explicit composer choice, including turning it off, still wins.

The numbers are approximate. Apple Mail Privacy Protection and Gmail's image proxy may fetch the image when a message is delivered, and many clients block remote images until the reader asks for them. The UI therefore says “no open recorded”, not “not opened”.

## Delivery ledger and click tracking

Each mailbox keeps one append-only table, `delivery_events`, describing what happened to every outbound message. A row has an `email_id` (`messages.id`, not the RFC 5322 Message-ID), a `type` (`queued`, `sent`, `delivered`, `soft_bounced`, `bounced`, `rejected`, `failed`, `complained`, `opened`, `clicked`, `attachment_downloaded`), a `source` (`send`, `pixel`, `redirect`, `download`, `dsn`, `provider`), the recipient or URL when relevant, an error cause and detail, JSON metadata, `occurred_at` and an optional `dedupe_key`. The unique partial index on `dedupe_key` makes a redelivered provider event a no-op. `messages.delivery_status` caches the collapsed lifecycle so the Sent list needs no aggregate query; deleting a message deletes its events. Events are kept for 180 days.

The vocabulary and `latestStatus()` live in `shared/delivery.ts`, shared by the Worker and the UI. The newest **terminal** outcome wins, so a late complaint overrides an earlier delivery while a `sent` or a soft bounce cannot downgrade a delivery. A new send attempt starts at its newest `queued` event, so retrying a failed message does not leave it looking failed. Engagement (`opened`, `clicked`, `attachment_downloaded`) is recorded but never changes the status. A member who downloads an attachment from a sent message records one `attachment_downloaded` row with the `download` source; one row per message is enough, so repeat downloads do not grow the table.

`MailboxDO.deliver` writes `queued` when a message enters OUTBOX, then `sent` with the provider Message-ID, or `failed` after the last attempt. A retryable failure writes `soft_bounced` and the alarm retries: that is a note about an attempt, not an outcome. Inbound delivery reports (`multipart/report; report-type=delivery-status`) are parsed in `workers/email/dsn.ts`; `5.x.x` becomes `bounced`, `4.x.x` becomes `soft_bounced`, and the report itself is still stored as ordinary mail. A report is untrusted input, so it can change the outcome only for a recipient this mailbox actually addressed. A report that names no recipient applies only when the original message had one. Matching is by the original Message-ID, best-effort.

## Provider delivery events

Cloudflare Email Service publishes delivery events for the domains it sends
from. The Worker consumes them from the queue named in `wrangler.jsonc`:

```jsonc
"queues": {
  "consumers": [
    { "queue": "cfw-mailbox-email-events", "max_batch_size": 20,
      "max_retries": 5, "dead_letter_queue": "cfw-mailbox-email-events-dlq" }
  ]
}
```

That `queues.consumers` entry is the whole binding. The Worker's `queue()`
handler reads the queue; there is no `EMAIL_EVENTS` Env binding and no producer
binding in the Worker. The operator creates the queue and the dead-letter queue,
and subscribes each sending domain to publish `message.delivered`,
`message.bounced`, `message.failed`, `message.rejected`, `message.complained`
and, optionally, `message.deferred`.

The consumer (`workers/email/events.ts`) maps the events to the ledger:

| Provider event | Ledger type |
|---|---|
| `message.delivered` | `delivered` |
| `message.bounced` | `bounced`, or `soft_bounced` when the bounce type says soft |
| `message.deferred` | `soft_bounced` |
| `message.failed` | `failed` |
| `message.rejected` | `rejected` |
| `message.complained` | `complained` |

Each row uses the `provider` source. An event names only the provider's
Message-ID, so the send path writes a mapping to the registry's
`provider_messages` table before the ledger write; the consumer looks it up and
gets the mailbox and internal message. That table keeps a row for 30 days. The
consumer writes one `delivery_events` row and updates
`messages.delivery_status` through the same `latestStatus()` rule as every other
event. The provider event ID is the `dedupe_key`, so a redelivered event is a
no-op. An event for an unmapped message is retried a few times and then
acknowledged and dropped, so one bad event cannot block the queue.

The queue is deployment state, not repository state: `pnpm run deploy` creates it
and its dead-letter queue, and the operator owns the subscription. The optional
**Delivery events** admin action creates one subscription per sending domain. It
uses `EVENTS_SETUP_TOKEN` to call `api.cloudflare.com` only when an administrator
clicks the button; it sends domain names, zone IDs, the queue ID and the
subscription body, never mail or a secret. A deployment without the subscription
still records its own sends, inbound reports, opens, clicks and attachment
downloads; it just does not see the provider's terminal events.

When a tracked draft is sent, `buildEmail` adds the pixel and then wraps every absolute `http(s)` link in the HTML part as `/c/<mailbox>/<message>.<signature>?u=<encoded target>`. The token is an HMAC-SHA256 over `mailboxId|messageId|url`, so it cannot be reused for another link; `mailto:`, `#`, non-http(s) links and our own `/c/` and `/t/` routes are left alone. The public route verifies the token, rate-limits by IP, records a `clicked` event with the URL, and answers a `302` with `Referrer-Policy: no-referrer` and `Cache-Control: no-store`; an invalid token redirects to `/`, so the route is never an open redirect. A signed-in member following their own link is detected with the Access token and not counted. The wrapper is applied only to the outgoing HTML: stored drafts, the Sent copy and mbox exports keep the original links.

## Analytics

The Analytics page and `GET /api/mailboxes/:id/analytics` are plain aggregates over the mailbox's own SQLite tables, computed in the Durable Object with no external service. Two cohorts keep the figures consistent: **sent** is `SENT`-labelled mail whose `sent_at` falls in the window, and **received** is mail without `SENT`, `DRAFT` or `OUTBOX` whose `received_at` does, including Spam, Screener and Trash, which are also counted per folder. Each day is bucketed by the caller's timezone offset, and every day in `[local midnight days-1 days ago, now)` is present even when it is zero. Delivery counts read the cached `messages.delivery_status`, opens come from `message_opens`, clicks from `delivery_events` of type `clicked`, and the SPF/DKIM/DMARC histogram buckets each stored verdict into pass, fail, none or other. The window math and bucket rules live in `shared/analytics.ts` so the Worker, the UI and the tests share one definition; Cloudflare's confirmation and DMARC reports are not consulted.

## One inbox over every mailbox

`GET /api/unified/threads` answers the inbox (or a folder, or a search) across every mailbox the caller can open. It asks each mailbox Durable Object for the same page size and the same keyset cursor, tags each row with its mailbox, and merges the answers by `last_message_at`. The next cursor is the last row actually returned, so a mailbox with more rows behind it simply answers the next request; no row is skipped or repeated. The page is available at `/unified`, linked from the sidebar when the person can open more than one mailbox, and its search box replaces the folder with a cross-mailbox search.

## Domain health

The admin page shows a readiness strip per domain, from `GET /api/admin/domains/health`. It is deliberately local: no outside service is queried. It counts mailboxes and aliases, shows the catch-all, and asks each mailbox on the domain when it last received or sent real mail (`MailboxDO.activity()` finds the newest non-draft message and the newest `SENT` message). Seeing a message is the only proof this Worker has that inbound routing or outbound sending is actually working, so "Receiving: not yet" points at Email Routing and MX setup rather than claiming a domain is broken. The remaining setup (Email Routing, MX, Email Service onboarding) is described in the admin copy and [Deploying](deploying.md).

## Backup and restore

`GET /api/admin/backup` writes one JSON file with the directory's configuration: domains (including catch-alls), mailboxes with their IDs, aliases and display names, members, and webhook endpoints with their sealed signing secrets. It deliberately holds no mail bodies (export a mailbox as mbox), no API tokens and no personal extension settings. Mailbox IDs are preserved, so a restore reconnects to any Durable Object data and R2 objects that survived.

`POST /api/admin/backup/restore` merges rather than replaces. It validates cross-references first (a mailbox's domain, an alias's mailbox, a webhook's mailboxes, and its URL through the same SSRF guard), then inserts only what is missing; an existing ID or address is counted as skipped, never overwritten. A dry run reports the same counts without writing. Restoring also clears any `deleted_mailboxes` tombstone for a mailbox ID it brings back, and the purge loop skips a tombstone whose mailbox exists again. Webhook secrets must open with the current `ENCRYPTION_KEY`; otherwise that endpoint is skipped rather than restored broken. The action is written to the audit log with its counts.

## Mailbox snapshots and restore

A mailbox snapshot is self-contained and lives in R2 under `backups/<mailbox>/<backup>/`: `manifest.json` holds the mailbox's settings, user labels with colours, filters, blocked senders, saved contacts and each person's writing identity (`userIdentities`, from 1.0), and `messages.mbox` holds every message except drafts and the outbox. The mbox covers messages at or below the maximum `rowid` read when the snapshot starts, so a message that arrives during the multipart write is left for the next snapshot instead of landing half-captured. The mbox is the ordinary export format, so a snapshot restores even after the mailbox's Durable Object rows and message blobs are gone. `X-Mailbox-Labels` keeps each message's labels and `X-Mailbox-Received-At` keeps its original arrival time, which ordinary imports otherwise approximate from the `Date` header.

`mailbox_backups` in the registry (migration v12) is the queue and the record. The `scheduled` Worker handler wakes every hour (`0 * * * *`); `enqueueScheduledBackups()` reads the deployment-wide settings from Advanced → Backups (enabled, UTC hour and retention) and queues one snapshot per mailbox only in the chosen hour, when its newest successful one is a day old. The registry alarm writes one snapshot per run, so a large mailbox cannot hold up the cron invocation or the rest of the queue. A manual **Back up now** enters the same queue; a mailbox has at most one queued or running snapshot, and a run interrupted for over an hour is marked failed so it can't block the mailbox forever. After each run, successful snapshots beyond the configured retention (14 by default) are removed, along with a few recent failures; their rows and both R2 objects are deleted.

The mailbox writes the mbox through an R2 multipart upload in 8 MiB parts because R2's single `put` stream needs a known length; memory stays flat regardless of mailbox size. The registry alarm marks the row `done` with the message count and byte size, or `failed` with a short reason.

A restore is an ordinary mbox import whose source is the snapshot (`imports.restore_id` and `imports.restore_manifest_key`, migration v22), so it reuses the batch/pause/resume/cursor machinery. Once the last message lands, `applyRestoreMetadata` puts the manifest back: user labels (creating missing ones and recolouring existing ones), filters with their old label IDs mapped to the restored ones, blocked senders, saved contacts, mailbox settings and per-user identities (only the columns the manifest carries; older snapshots have none). A filter that already exists by query and actions is left alone; contacts merge by email address. Restore is a merge, never a replacement: messages are de-duplicated by Message-ID, mail newer than the snapshot stays, and restoring the same snapshot twice is harmless. It is additive for existing messages too: a restore does not rewind their read, star or label state, so a person who read or labelled old mail after the snapshot keeps that change. The snapshot's mbox is never deleted by the import path (only a user's own uploaded file is), so a failed or cancelled restore doesn't destroy the backup.

## Audit log

`audit_log` (registry migration v10) is append-only and outlives the thing it names. A row records the actor's email, whether a person or an API token made the change (and which token), the target (a domain, mailbox ID, alias address, token ID, filter ID, snapshot ID…), small non-secret details, and the time. It covers every directory change (domains, mailboxes, aliases, members, tokens, webhooks), administrator grants and revocations, mailbox renames, mailbox settings and retention runs, labels, filters, imports and exports, downloaded messages and attachments, webhook tests and delivery retries, snapshot creation/download/deletion and mailbox restores, and conversation assignments. Refused and failed admin requests are recorded by the API's error handler as `admin.denied` (403) or `admin.failed` (any other error on a mutating admin route), with the method, status and reason. Mail bodies, note bodies and secrets never go in it.

The log keeps the newest 5000 rows and prunes older ones on write. `GET /api/admin/audit` filters by action, actor, target, a free-text `q`, and a date range; the same filters feed `/api/admin/audit/export` as CSV or JSON. A failed audit write is logged and does not fail the action.

## Webhooks and the event stream

Every mailbox has a small append-only log, `outbox_events`, of the things an integration may want to know: `message.received`, `message.sent`, `message.delivery_failed`, `message.bounced`, `message.opened`, `message.clicked` and `approval.requested`. A received event is written in the same transaction that stores the mail (including Spam, with `spam: true`), but never for mail from a blocked sender, drafts, or imported mail. Outbound events are derived from `delivery_events` rows: `sent` becomes `message.sent`, `failed` and `rejected` become `message.delivery_failed`, `bounced` becomes `message.bounced`, and `opened` and `clicked` map directly. `queued`, `delivered`, `soft_bounced` and `complained` are progress, not webhook events. An `approval.requested` event is written when a token's send is held, keyed by the approval ID so a retried request doesn't duplicate it. Each event's `event_id` is derived from the message or ledger row it describes, so the unique index makes a repeated write a no-op.

The payload is a small JSON envelope (`id`, `type`, `created_at`, `mailbox`, `data`) with the message's IDs, sender, recipients, subject, snippet, attachment flag, labels, folder, spam flag and, where relevant, `detail` (recipient, reason, URL, provider Message-ID). It never carries the body.

A cursor in Durable Object storage (`webhook:cursor`) records the last outbox ID handed to the directory. `flushWebhookEvents()` reads the rows after it, calls the registry's `enqueueWebhookEvents`, and only then advances the cursor; a failed call leaves the rows to be retried. It runs after an ingest and after a ledger write (through `ctx.waitUntil`, so mail handling never waits for a webhook), and from the mailbox's alarm. The same table feeds `GET /api/events`, which polls each chosen mailbox's `eventsSince()` and merges the results.

The registry holds `webhook_endpoints` and `webhook_deliveries` (migration v6). An endpoint's signing secret is sealed with `ENCRYPTION_KEY` under `webhook:<id>`, so it is never stored in the clear and a ciphertext copied to another endpoint won't open. Fan-out matches enabled endpoints by event type and mailbox scope and inserts one pending delivery per endpoint; the unique `(endpoint_id, event_id)` index makes a retried fan-out harmless. The newest 100 settled deliveries per endpoint are kept. Pruning removes only `success` and `failed` rows, so a burst of events can never delete work that has not been sent. A pending backlog above 1,000 rows is bounded by marking its oldest rows `failed` with the reason "Delivery backlog overflow"; a pending row is never dropped.

`RegistryDO.alarm()` claims due deliveries (a short lease stops an alarm and a manual retry both sending), opens the secret, and POSTs the exact stored body with a 10-second timeout and `redirect: "manual"`. Headers are `X-Mailbox-Event`, `X-Mailbox-Delivery`, `X-Mailbox-Timestamp`, `X-Mailbox-Attempt` and `X-Mailbox-Signature`. A `2xx` succeeds; anything else is retried after 1 minute, 5 minutes, 30 minutes, 2 hours and 6 hours, then fails. The endpoint's consecutive-failure streak resets on success and turns the endpoint off after 20 failures spanning at least 12 hours. The transport is injectable (`workers/webhooks/transport.ts`), so tests never touch the network.

Endpoints are typed in by an admin, so they are an SSRF surface. `shared/outbound-url.ts` accepts only `https://` on port 443 with a public host name: it refuses IP literals (which also catches the URL parser's numeric and octal IPv4 forms), `localhost`, `.local`/`.internal` names, throwaway development hostnames, and this deployment's own host (from `APP_ORIGIN`, or the request's origin). It runs when an endpoint is saved and again before every attempt, and redirects are never followed.

A receiver should verify the signature over the raw request body, not a re-serialised object:

```js
import express from "express";
import { createHmac, timingSafeEqual } from "node:crypto";

const app = express();

app.post("/mailbox/events", express.raw({ type: "application/json" }), (req, res) => {
  const timestamp = Number(req.get("X-Mailbox-Timestamp"));
  // Reject a captured request replayed later.
  if (!Number.isFinite(timestamp) || Math.abs(Date.now() / 1000 - timestamp) > 300) return res.sendStatus(400);

  const expected = "v1=" + createHmac("sha256", process.env.WEBHOOK_SECRET)
    .update(`${timestamp}.${req.body.toString("utf8")}`)
    .digest("hex");
  const given = req.get("X-Mailbox-Signature") ?? "";
  if (given.length !== expected.length || !timingSafeEqual(Buffer.from(given), Buffer.from(expected))) {
    return res.sendStatus(401);
  }

  const event = JSON.parse(req.body.toString("utf8"));
  // Deduplicate on event.id: a retry sends the same body again.
  res.sendStatus(204);
});
```

`GET /api/events` streams the same payloads as `text/event-stream` (`id:`, `event:`, `data:`), with a keep-alive comment every 25 seconds. It replays up to 24 hours from `outbox_events`, re-checks mailbox access every 30 seconds, and closes after about four minutes; the encoded `id:` carries a cursor per mailbox so a reconnect doesn't skip or repeat events. The in-app WebSocket (`threads.changed`, `thread.assigned`, `thread.mentioned`, `send.failed`) is unchanged.

## Notifications and offline mail

**Push.** Each install makes its own VAPID key pair the first time someone turns notifications on and keeps it in the registry Durable Object, so there's nothing to configure. A browser's subscription is stored with the mailboxes it wants to hear about and five per-event switches (`newMail`, `snooze`, `assignment`, `mention`, `approval`). When a message is stored still unread in the Inbox (after filters), the Worker encrypts a small payload (sender, subject, a line of text) for each subscribed browser with the `aes128gcm` Web Push encoding and sends it to that browser's push service. The same channel says when snoozed conversations return, when an API token's send is waiting for approval, when a conversation is assigned to you, and when a note mentions you; a click opens the conversation, the Inbox, or Approvals. Assignment and mention pushes go only to the people named, not to every subscriber, and a mention's push carries the note's first line because only somebody who can read it receives it. Open pages also hear the assignment or mention over the mailbox socket as a toast (the note text is not sent there). Only that browser can read a payload. Whether the user may still open the mailbox is checked again before every notification. Subscriptions the push service reports as gone are deleted. The Worker only delivers to the major push services (Google, Mozilla, Apple, Microsoft), so a made-up endpoint can't make it call arbitrary URLs.

**Service worker** (`public/sw.js`). It keeps the app's code and pages so Mail opens without a connection, and shows notifications (a click opens the conversation). With **Offline mail** on, it also keeps the answers to the API reads that matter for reading (you, labels, settings, folder lists, conversations, inline images): fresh from the network when online, the saved copy when not, marked so the app can say it's showing saved mail. The app keeps the newest Inbox conversations saved in the background. Saved mail is tied to the signed-in user: a different account in the same browser wipes it first.

## Reading mail safely

HTML mail is sanitised with DOMPurify, which strips scripts, event handlers, forms and embeds. It is then rendered in an iframe with no script permission. A Content Security Policy inside that iframe blocks remote images, CSS backgrounds and fonts until the user clicks **Display images**, so senders can't track opens. `cid:` images are served from the message's own attachments, and links open in a new tab without a referrer.

## Security

- **Sign-in:** every API request must carry a valid Cloudflare Access token for this application, checked by the Worker itself; mailbox access is then checked per mailbox, and unknown or forbidden mailboxes answer 404. A `ttk_` API token authenticates as the person it belongs to, within its scopes and mailbox list; only a SHA-256 hash of its secret is stored, compared in constant time. The legacy `MCP_TOKEN` still works as an all-scope token.
- **Cross-site requests:** state-changing requests must be JSON (which forces a CORS preflight) and come from the app's own origin; WebSocket upgrades must too.
- **Pages** are sent with a per-request nonce Content Security Policy (no inline scripts without the nonce, no framing, no plugins) and `X-Frame-Options`, `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy` and, over HTTPS, HSTS. Static files get the same via `public/_headers`.
- **Notifications** are end-to-end encrypted for the subscribed browser (RFC 8291) and signed with this install's VAPID key (RFC 8292). They're only sent to people who can still open the mailbox, and only to known push services.
- **Mail content** is sanitised and shown in a sandboxed iframe with its own stricter policy (see [Reading mail safely](#reading-mail-safely)). Attachments and "Show original" are served with `nosniff` and a sandboxing CSP, and only images display inline.
- **Open tracking** is off by default and per-message. It stores only aggregate open timestamps and a count — no IP address or user agent. The pixel and click routes are the only public endpoints; each verifies a signed token before addressing a mailbox, and the pixel returns the same image for invalid tokens.
- **Click tracking** uses the same opt-in. The redirect verifies an HMAC over the mailbox, message and target before addressing a mailbox, only redirects to `http(s)`, and records no IP address. Invalid tokens go to `/`, never to a user-supplied URL, so the public route cannot be used as an open redirect.
