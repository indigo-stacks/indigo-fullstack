# Migrating Email Sending from Plunk to Cloudflare Email Service

Research and migration plan. Sources: Cloudflare Email Service docs
([send emails](https://developers.cloudflare.com/email-service/get-started/send-emails/),
[Workers API](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/),
[send bindings](https://developers.cloudflare.com/email-service/configuration/send-bindings/),
[domains](https://developers.cloudflare.com/email-service/configuration/domains/),
[limits](https://developers.cloudflare.com/email-service/platform/limits/),
[pricing](https://developers.cloudflare.com/email-service/platform/pricing/),
[local dev](https://developers.cloudflare.com/email-service/observability/local-development/sending/),
[event subscriptions](https://developers.cloudflare.com/email-service/reference/event-subscriptions/)),
verified against this repo on 2026-07-18.

## TL;DR

The queue architecture stays exactly as it is. Only the last hop changes:
the email consumer worker replaces its Plunk HTTP call with the Cloudflare
`send_email` binding (`env.EMAIL.send(...)`). No new secrets, no API keys —
the binding authenticates via the Cloudflare account itself. What _is_ needed:
onboard the sending domain (the domain in `SEND_EMAIL_FROM`) for Email
Sending (one-time DNS setup, see [Prerequisites](#prerequisites-manual-before-deploying-any-code)), have the Workers Paid plan, and rework the worker's error/retry logic
around Cloudflare's typed error codes.

## Current architecture (as-is)

```
User Request → Main App → queueEmail() → CF Queue (EMAIL_QUEUE)
                                              │
                                              ▼
                            indigo-email-queue-consumer worker
                            renders React Email template
                                              │
                                              ▼
                                    Plunk API (HTTP) ✉️
```

- `src/lib/email.ts` — `queueEmail()`: locals dev logs to console; prod sends
  `EmailQueueMessage` to the `EMAIL_QUEUE` queue producer binding.
- `workers/indigo-email-queue-consumer/src/index.ts` — queue consumer:
  renders the template, calls `sendEmailWithPlunk()`, `ack()` on success,
  `retry({delaySeconds: 30 * 2^attempts})` on any failure; DLQ
  `indigo-email-queue-dlq` after `max_retries: 3`.
- `workers/indigo-email-queue-consumer/src/send-email.ts` — the only Plunk
  code in the repo: `POST https://next-api.useplunk.com/v1/send` with
  `PLUNK_API_KEY`, parses `SEND_EMAIL_FROM` (`"Name <addr>"`) into
  `{name, email}`, sends HTML-only body with `subscribed: false`.
- `SEND_EMAIL_FROM` var is `"Indigo Stack <noreply@indigostack.org>"` in both
  wrangler configs; `PLUNK_API_KEY` is a wrangler secret on the worker only
  (not in `.dev.vars.example` or `src/env.d.ts`).
- Tests (`tests/unit/email-worker-render.test.ts`,
  `tests/unit/utils/email.test.ts`,
  `tests/unit/email-worker-manifest.test.ts`) cover rendering and manifest
  versions — none reference Plunk. `pnpm email-worker:check` type-checks the
  worker with `@cloudflare/workers-types@5.20261015.1`.

## Target architecture (to-be)

```
User Request → Main App → queueEmail() → CF Queue (EMAIL_QUEUE)
                                              │
                                              ▼
                            indigo-email-queue-consumer worker
                            renders React Email template
                                              │
                                              ▼
                              env.EMAIL.send() → Cloudflare Email Service ✉️
```

Decision: **keep the queue + consumer worker** and swap only the send
transport. Calling the binding directly from the main app was rejected — it
would lose the async delivery, retry/DLQ semantics, and CPU isolation that the
queue system exists to provide.

## Prerequisites (manual, before deploying any code)

This section is account and DNS work in Cloudflare. A deploy cannot do it, so
do it before the worker cutover ships. It applies to any project built from
this template: replace `example.com` with the domain in your
`SEND_EMAIL_FROM`, and `noreply@example.com` with that address. Only that one
domain needs onboarding.

Each step shows the dashboard path and, where one exists, the equivalent
[`cf`](https://www.npmjs.com/package/cf) CLI command. The `cf` CLI is in beta
(checked with `1.0.0-beta.13`), so confirm flags with `--help` if a command
fails. Before you start:

```bash
cf auth whoami                         # confirm the right login and account
export CLOUDFLARE_ACCOUNT_ID=<account-id>  # from whoami, if you have several
```

### Sequence at a glance

Do the steps in this order. Steps 0–1 change nothing; step 2 is the first
write.

| #   | Step                                           | Changes DNS? |
| --- | ---------------------------------------------- | ------------ |
| 0   | Check plan, zone, and existing mail records    | No           |
| 1   | Preview the records onboarding will add        | No           |
| 2   | Onboard the domain for Email Sending           | Yes          |
| 3   | Set DMARC to `p=none` immediately after step 2 | Yes          |
| 4   | Verify the records                             | No           |
| 5   | Review domain settings                         | No           |
| 6   | Match the sender address in the worker config  | No (code)    |

Then deploy the worker (rollout checklist, step 8) and send one real email
(step 9).

### 0. Check plan, zone, and existing mail records (read-only)

1. **Workers Paid plan.** Sending to arbitrary recipients requires it
   (verified destination addresses are free on all plans, but sign-up
   recipients are arbitrary). Dashboard: _Workers & Pages_ → _Plans_. Email
   Routing works on Free; Email Sending to arbitrary recipients does not.

   ```bash
   cf accounts subscriptions get   # look for rate_plan.id "workers_paid"
   ```

2. **Cloudflare DNS.** Email Service works only for zones on Cloudflare DNS,
   in the same account as the worker.

   ```bash
   cf zones list --name example.com   # status must be "active"
   dig NS example.com +short          # *.ns.cloudflare.com
   ```

3. **Existing mail records.** Email Sending adds records on the `cf-bounce`
   subdomain and on `_dmarc`. List what the zone already has, so you know
   whether an existing `_dmarc` record will be replaced and whether the root
   domain already receives mail:

   ```bash
   cf dns records list -z example.com --type TXT
   cf dns records list -z example.com --type MX
   ```

   If `_dmarc.example.com` already exists with a policy you rely on, write it
   down now. You will set it again in step 3.

4. **Sending mode and quota.**

   ```bash
   cf email-sending limits get   # recipient_mode should be "arbitrary"
   ```

   `quota` and `usage` can show `null`, also right after onboarding. That is
   not an error.

5. **No API token needed** for the binding path. The Workers binding
   authenticates as the account. Tokens matter only for the REST API, which
   this template does not use.

### 1. Preview the records (read-only)

```bash
cf email-sending subdomains list -z example.com                         # [] = not onboarded
cf email-sending subdomains preview -z example.com --name example.com   # records to be added
```

`preview` is a POST request, but it changes nothing. It returns the records
that onboarding will add, and an `errors` list that names each record that is
missing today. Before onboarding, every record shows as missing; that is
expected.

### 2. Onboard the sending domain

Dashboard:

1. **Compute** → **Email Service** → **Email Sending**
   (<https://dash.cloudflare.com/?to=/:account/email-service/sending>).
2. Select **Onboard Domain**.
3. Choose your domain from the account's zones.
4. Review the DNS records Cloudflare will add (table below), then select
   **Done**.

CLI equivalent:

```bash
cf email-sending subdomains create -z example.com --name example.com
```

> **⚠️ Onboard Email Sending only.** Email Sending and Email Routing are
> separate onboardings with separate DNS. Sending records live on the
> `cf-bounce` subdomain and cannot conflict with existing mail. Do **not**
> onboard Email Routing unless you want inbound routing: it replaces the
> **root-domain MX records**, which breaks any existing mail flow on the
> domain.

Records Cloudflare creates for Email Sending. The sending records sit on
`cf-bounce`, so they never touch the root domain's MX or SPF. Only DMARC sits
on the root domain, at `_dmarc`:

| Record | Name                               | Purpose                                                                 |
| ------ | ---------------------------------- | ----------------------------------------------------------------------- |
| MX ×3  | `cf-bounce.example.com`            | Route bounce emails back to Cloudflare (`route1/2/3.mx.cloudflare.net`) |
| TXT    | `cf-bounce.example.com`            | SPF: `v=spf1 include:_spf.mx.cloudflare.net ~all`                       |
| TXT    | `cf-bounce._domainkey.example.com` | DKIM public key (selector managed by Cloudflare)                        |
| TXT    | `_dmarc.example.com`               | DMARC policy: **`v=DMARC1; p=reject;`** (change it in step 3)           |

Records on Cloudflare DNS usually appear in 5–15 minutes; allow up to 24 h.

### 3. Set DMARC to `p=none` (right after step 2)

Onboarding writes `v=DMARC1; p=reject;` to `_dmarc.example.com` (confirmed in
the `preview` output). Cloudflare recommends `p=none` (monitor only) for a new
sending setup, then `p=quarantine` or `p=reject` once reports show that
legitimate mail passes alignment. `p=reject` also applies to every other
sender that uses the domain, so change it before you send anything.

The `cf-bounce` records stay locked by Email Service; the `_dmarc` record is
editable.

Dashboard: _DNS_ → _Records_ → edit the `_dmarc` TXT record to
`v=DMARC1; p=none;`.

CLI equivalent:

```bash
cf dns records list -z example.com --type TXT --name _dmarc.example.com   # copy the id
cf dns records edit <record-id> -z example.com --body '{"content":"v=DMARC1; p=none;"}'
```

If you wrote down an existing DMARC policy in step 0, decide now whether to
restore it instead.

### 4. Verify the records

```bash
cf email-sending subdomains list -z example.com                         # domain is listed
cf email-sending subdomains preview -z example.com --name example.com   # errors list is empty

dig TXT cf-bounce.example.com +short | grep spf   # SPF
dig TXT cf-bounce._domainkey.example.com +short   # DKIM
dig TXT _dmarc.example.com +short                 # must show p=none
dig MX cf-bounce.example.com +short               # bounce routing
```

Dashboard: **Compute** → **Email Service** → **Email Sending** → select the
domain → **Settings**. The **DNS records** section lists the four record
groups above. Each shows **Locked** or **Unlocked**; both mean the record is
correct (Locked means Email Service manages it). Do not unlock or edit the
`cf-bounce` records.

If records are missing right after onboarding, wait 5–15 minutes and check
again. That is normal propagation, not a failure.

### 5. Review domain settings (Email Sending → domain → Settings)

The `subdomains create` and `subdomains list` output shows the two settings
as `drop_suppressed_recipients` and `preview_enabled`.

| Setting                         | Default            | Keep/Change                                                                                                                                                                                                                                    |
| ------------------------------- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Drop suppressed recipients**  | Off                | Keep **off** for launch. With single-recipient transactional sends, off means a suppressed recipient surfaces as an `E_RECIPIENT_SUPPRESSED` throw, which the worker's ack-and-log policy records per message. On would silently drop instead. |
| **Email preview**               | On for new domains | Keep **on**. It stores sent message content in the Activity log for ~7 days, which helps verify rendered templates in production.                                                                                                              |
| **DMARC** (record, not setting) | `p=reject`         | Set to `p=none` (step 3).                                                                                                                                                                                                                      |

### 6. Match the sender address in the worker config

The `from` address must belong to the onboarded domain. In
`workers/indigo-email-queue-consumer/wrangler.jsonc`:

- `vars.SEND_EMAIL_FROM` — for example `Your App <noreply@example.com>`.
- `send_email[0].allowed_sender_addresses` — `["noreply@example.com"]`, the
  same address. A mismatch makes every send fail with a sender error, which
  retries into the DLQ.

The links in verification and password-reset emails come from
`BETTER_AUTH_BASE_URL` in the root `wrangler.jsonc`, not from the worker. Set
it to the app's canonical URL, and make sure that host resolves to the app
before you test those emails. If it does not, the emails send but their
links are broken.

If the sender ever moves to another domain, onboard that domain first
(steps 0–5).

### Done when

- [ ] Workers Paid plan confirmed on the account
- [ ] Domain is an active zone on Cloudflare DNS in the same account
- [ ] Domain onboarded under **Email Sending** (not Email Routing)
- [ ] `preview` returns no errors; all four `cf-bounce`/`_dmarc` record
      groups show as Locked or Unlocked in Settings
- [ ] `dig TXT _dmarc.example.com` shows `p=none`
- [ ] Settings reviewed: Drop suppressed recipients off, Email preview on
- [ ] `SEND_EMAIL_FROM` and `allowed_sender_addresses` use the onboarded
      domain

No account-level API token or secret is required for the binding path.

## Code changes

### 1. `workers/indigo-email-queue-consumer/wrangler.jsonc`

Add the binding (no restriction attributes needed; optionally restrict senders
with `allowed_sender_addresses: ["noreply@indigostack.org"]` as a hardening
step):

```jsonc
{
  // …existing config…
  "send_email": [{"name": "EMAIL"}]
}
```

Do **not** set `"remote": true` — that makes `wrangler dev` send real emails.
The default local simulation logs the email and writes the content to local
files, which matches our dev posture.

### 2. `workers/indigo-email-queue-consumer/src/index.ts`

- `Env`: drop `PLUNK_API_KEY: string`, add `EMAIL: SendEmail` (type exists in
  the pinned `@cloudflare/workers-types@5.20261015.1`; if the structured
  builder isn't in those types, define the interfaces locally or bump the
  package alongside the root — the manifest test requires ranges to match).
- Swap `sendEmailWithPlunk(...)` for the binding call (see 3).

### 3. Replace `src/send-email.ts` with a binding-based sender

```ts
interface SendEmailFrom {
  name: string;
  email: string;
}

export async function sendEmailWithCloudflare(
  email: SendEmail,
  to: string,
  subject: string,
  html: string,
  text?: string,
  sendEmailFrom?: string
): Promise<{messageId: string}> {
  const from = parseFrom(sendEmailFrom); // same "Name <addr>" parsing as today
  const result = await email.send({
    to,
    from, // {email, name} — display name is preserved
    subject,
    html,
    ...(text ? {text} : {})
  });
  return result; // {messageId}
}
```

The structured builder supports `to/from/cc/bcc/replyTo/attachments/headers`,
but our queue messages only ever carry a single `to` — no template changes
needed. Attachments are not used anywhere (good: binary attachment content
can't be serialized by the local simulator).

### 4. `src/render-template.ts` (recommended, small)

Return `{html, text}` instead of a bare HTML string, rendering the text part
with `render(node, {plainText: true})`. Today only HTML is sent; a plain-text
alternative improves deliverability and costs one render pass. Can be a
follow-up if we want the smallest possible diff.

### 5. Error handling & retry policy (behavior change, important)

Plunk failures were opaque strings, so the consumer retried _everything_.
Cloudflare errors carry a `.code`, which lets us stop burning retries on
permanent failures:

| Code                                                                                                  | Meaning               | Action                                                           |
| ----------------------------------------------------------------------------------------------------- | --------------------- | ---------------------------------------------------------------- |
| `E_RATE_LIMIT_EXCEEDED`                                                                               | Rate limit hit        | **retry** (existing backoff fits)                                |
| `E_INTERNAL_SERVER_ERROR`                                                                             | Service hiccup        | **retry**                                                        |
| `E_DELIVERY_FAILED`                                                                                   | SMTP delivery failure | **retry** (may be transient)                                     |
| `E_DAILY_LIMIT_EXCEEDED`                                                                              | Daily quota reached   | **retry** → DLQ; replay after the quota resets                   |
| `E_VALIDATION_ERROR`, `E_FIELD_MISSING`, `E_HEADER_*`, `E_CONTENT_TOO_LARGE`, `E_TOO_MANY_RECIPIENTS` | Bad payload           | **ack + log** — retrying identical bytes can't succeed           |
| `E_SENDER_NOT_VERIFIED`, `E_SENDER_DOMAIN_NOT_AVAILABLE`, `E_ACCOUNT_SUSPENDED`                       | Config/account        | **retry** → DLQ; replay after the dashboard fix                  |
| `E_RECIPIENT_SUPPRESSED`                                                                              | CF suppression list   | **ack + log** — correct outcome for a bounced/complained address |

Only errors caused by the message itself are acked. Config, account, and
quota errors hit every message alike and clear once the cause is fixed, so
acking them would drop every email sent during the outage (for example, all
verification mails while the domain onboarding is incomplete). Retrying them
instead parks them in the DLQ, where they can be replayed.

Implement as a `NON_RETRYABLE` code set; `ack()` for those, keep the current
`retry({delaySeconds: 30 * 2^attempts})` + DLQ for the rest. `attempts`
starts at 1, so the delays are 60 s / 120 s / 240 s and a message reaches the
DLQ about 7 minutes after its first failure (`max_retries: 3`).

### 6. What gets deleted at cutover

- `send-email.ts` Plunk implementation (replaced).
- `PLUNK_API_KEY` worker secret: `npx wrangler secret delete PLUNK_API_KEY
--config workers/indigo-email-queue-consumer/wrangler.jsonc`.
- No root-app changes: `queueEmail()`, `email-queue.ts`, templates,
  `EMAIL_QUEUE` producer binding, `.dev.vars.example`, and `src/env.d.ts` are
  untouched.

## Compatibility check

- Worker `compatibility_date: 2026-09-03`. The structured `EmailMessageBuilder`
  API is recent; docs say "set compatibility_date to today". Verify the
  structured builder works at this date during implementation; if not, bump
  the worker's compatibility date as part of the PR.
- `@cloudflare/workers-types@5.20261015.1` should include the `SendEmail`
  structured types; `pnpm email-worker:check` will confirm.

## Limits (verified against our usage)

| Limit                | Value                                       | Our exposure                                 |
| -------------------- | ------------------------------------------- | -------------------------------------------- |
| Recipients per email | 50 combined                                 | 1 — fine                                     |
| Message size         | 5 MiB                                       | Templates only — fine                        |
| Subject length       | 998 chars                                   | Fine                                         |
| Custom headers       | 20 allowlisted / 16 KB                      | None sent                                    |
| Daily sending quota  | Starts conservative, scales with reputation | 1,000/day seen after the first send; monitor |

New accounts start with a conservative daily quota that scales with
deliverability. The suppression list is Cloudflare-managed (hard bounces and
spam complaints add entries); "Drop suppressed recipients" is off by default —
with single-recipient transactional sends, an `E_RECIPIENT_SUPPRESSED` throw
surfaces per message, which our ack-and-log policy handles.

## Pricing

Workers Paid: **3,000 emails/month included, then $0.35 per 1,000**. Sent
emails that hard-bounce still count; API-rejected or suppressed sends don't.
For this project's transactional volume this is effectively free after the
plan cost. Compare against current Plunk spend at review time.

## Observability changes

- `wrangler tail indigo-email-queue-consumer` still works as before.
- **Quirk:** sends via the `send_email` binding show as _dropped_ in the
  Email Routing summary even when delivered — use **Email Sending metrics and
  the activity log** (dashboard / GraphQL Analytics) for outbound truth.
- DLQ and queue metrics monitoring unchanged.

## Optional phase 2 (not in this migration)

- **Event subscriptions** (`message.delivered` / `deferred` / `bounced` /
  `failed` / `rejected`) publish per-sending-domain lifecycle events to a
  queue — would let us track delivery outcomes per user. Requires a new queue
  - consumer or HTTP pull consumer; defer until we need delivery analytics.
- **MTA-STS** configuration for the sending domain.

## Docs to update after the code migration

- `AGENTS.md` — Email System Architecture section says "Plunk API exclusively";
  rewrite for CF Email Service, and the Local-dev bullet (console-logging rule
  stays the same).
- `skills/indigo-email/SKILL.md` — architecture diagram, "Initial Setup"
  (remove the `PLUNK_API_KEY` secret step, add domain onboarding),
  Troubleshooting table, and the architecture line in the description.
- `README.md` if it mentions Plunk (grep after migration).

## Rollout checklist

1. ⬜ Confirm Workers Paid plan + Cloudflare DNS on the sending domain (Prerequisites, steps 0–1)
2. ⬜ Onboard the domain for Email Sending, set DMARC `p=none` at once, verify the records (steps 2–5)
3. ⬜ Add `send_email` binding to worker wrangler.jsonc
4. ⬜ Replace Plunk sender with `env.EMAIL.send()`; update `Env`
5. ⬜ Add error-code-aware retry policy (non-retryable set)
6. ⬜ (Recommended) add plain-text part via `render(..., {plainText: true})`
7. ⬜ `pnpm email-worker:check`, `pnpm test:run`, `pnpm build`
8. ⬜ Deploy worker (`pnpm email-worker:deploy`) **before** anything that sends
9. ⬜ Send a real email end-to-end ([Test send](#test-send-after-deploy)); check activity log + inbox
10. ⬜ Delete `PLUNK_API_KEY` secret; cancel Plunk once confirmed
11. ⬜ Update `AGENTS.md` + `skills/indigo-email/SKILL.md`

## Test send after deploy

Use this to test the queue, the worker, and Email Sending without the app.
It puts one message on the queue, as `queueEmail()` would.

1. Watch the worker logs in a second terminal:

   ```bash
   npx wrangler tail indigo-email-queue-consumer --format pretty
   ```

2. Get the queue ID:

   ```bash
   cf queues list   # find "indigo-email-queue" and copy its queue_id
   ```

3. Push a `welcome` message (the body is an `EmailQueueMessage` from
   `src/lib/email-queue.ts`) to an inbox you control:

   ```bash
   cf queues messages push <queue-id> --body '{
     "body": {
       "to": "you@example.net",
       "subject": "Email Service test",
       "template": {"type": "welcome", "props": {"name": "Test"}},
       "locale": "en",
       "queuedAt": "2026-01-01T00:00:00Z"
     },
     "content_type": "json"
   }'
   ```

4. Expect these log lines, then the email in the inbox:

   ```
   Processing email for you@example.net (template: welcome, locale: en, …)
   ✅ Email sent successfully to you@example.net
   ```

5. Confirm on the Cloudflare side:

   ```bash
   cf email-sending limits get   # usage.sent goes up by 1
   ```

   Dashboard: **Email Sending** → the domain → **Activity** shows the
   message; with Email preview on, it also shows the rendered content.

If the log shows a sender error instead, check step 6 of the prerequisites.
A failed send retries three times (about 7 minutes in all), then goes to
`indigo-email-queue-dlq`.

The deploy output lists the binding as
`env.EMAIL (unrestricted - senders: noreply@example.com)`. "Unrestricted"
means any recipient; the sender is still limited to that address.

## Local development (unchanged posture)

- `queueEmail()` still short-circuits to console logging when
  `BETTER_AUTH_BASE_URL` is localhost — the binding is never reached.
- `pnpm email-worker:dev` (full local queue): `wrangler dev` simulates the
  binding — email content is logged and written to local files
  (`/tmp/miniflare-*/files/...`), nothing is sent. Slightly _better_ than
  today: the rendered output is inspectable.
- Opt-in only, per-developer: `"remote": true` on the binding makes local dev
  send real email through the production service. Not enabled in the repo.

## Open decisions

1. **DMARC policy at onboarding** — Resolved: onboarding writes `p=reject`
   (seen in the `preview` output). Change it to `p=none` right after
   onboarding (Prerequisites, step 3).
2. **Binding hardening** — add `allowed_sender_addresses:
["noreply@indigostack.org"]`? Cheap blast-radius guard; recommend yes.
3. **Plain-text part** — in this PR or a follow-up? (Recommend this PR; ~20
   lines.)
4. **`E_DAILY_LIMIT_EXCEEDED`** — ack-and-log vs. retry-and-DLQ. Decided:
   retry-and-DLQ, like the other config/account errors. Acking would drop
   every email sent until the quota resets; the DLQ keeps them for a replay.
