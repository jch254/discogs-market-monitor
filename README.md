# [Discogs Wantlist Marketplace Monitor](https://discogs.603.nz)

![Build Status](https://codebuild.ap-southeast-2.amazonaws.com/badges?uuid=eyJlbmNyeXB0ZWREYXRhIjoiUDhXeDRQQlY5UXRDRDY1RHVDSm5sK1d6TEp0UDR0QTl3QXE4V0NoZkZKZFZ6SVp3WUJBSFVtdW9iMm5CQlVzbVl5b2hHZi8zUEptZGMzdmo3b0JOcHlZPSIsIml2UGFyYW1ldGVyU3BlYyI6Inh5aTgyT0NBa2VnVmxtVFkiLCJtYXRlcmlhbFNldFNlcmlhbCI6MX0%3D&branch=master)

Discogs Wantlist Marketplace Monitor powered by Serverless, Step Functions, TypeScript and Node.js. For every release on a user's wantlist it tracks how many copies are for sale and the lowest price, using the official [Discogs API](https://www.discogs.com/developers) (`GET /marketplace/stats/{release_id}`), and emails a digest when more copies go on sale or the lowest price drops. It runs as an AWS Step Functions workflow: immediately when you sign up, then every twelve hours via EventBridge.

It is multi-tenant: anyone can self-register their own monitor via a small HTTP API. Registering runs the workflow immediately for that user, and a scheduled dispatcher then re-runs it independently for every registered user every twelve hours.

> **What it tracks:** the number of copies for sale and the lowest price per release. The official API has no endpoint that lists a release's individual marketplace listings, so the monitor can't filter by the country a listing ships from or show per-listing details (condition, seller, comments). Each digest entry links to the release's sell page on Discogs, where those details are one click away.

## Sign up (register your own monitor)

The deployed service exposes an HTTP API so users can set up their own monitor without touching infrastructure or SSM parameters.

Register (or update) a monitor:

```bash
curl -X POST https://<your-api-host>/monitors \
  -H 'content-type: application/json' \
  -d '{
    "username": "your_discogs_username",
    "destinationEmail": "you@internet.com",
    "discogsToken": "optional_personal_access_token"
  }'
```

- `username` (required): your Discogs username; its wantlist is checked.
- `destinationEmail` (required): where the digest is emailed.
- `discogsToken` (optional): a [Discogs personal access token](https://www.discogs.com/settings/developers). Required only to read a **private** wantlist; public wantlists work without it (the shared service token is used as a fallback). When set it is also used for the marketplace stats calls, so prices come back in that account's currency. The token is stored but never returned by the API.

A `shipsFrom` field from older clients is accepted and ignored.

The endpoint upserts by username, so re-posting updates your config. Posting prints the stored config back (with `hasDiscogsToken` instead of the secret), sends a confirmation email, and kicks off an immediate first run. The first run records a baseline for every release, so your first digest arrives once something changes.

Unsubscribe:

```bash
curl -X DELETE https://<your-api-host>/monitors/your_discogs_username
```

Unsubscribing also purges the user's stored workflow state (release snapshots and the alert ledger), so re-registering later starts from a fresh baseline.

After Serverless deploys, the API host is printed in the stack outputs (the `httpApi` endpoint).

> The signup endpoint is unauthenticated for simplicity. For a public production deployment, front it with throttling/WAF or an API key and verify `destinationEmail` to prevent abuse.

## Frontend (signup UI)

A small self-service web UI for the same `POST /monitors` / `DELETE /monitors/{username}` API is hosted at **[discogs.603.nz](https://discogs.603.nz)**, so you can register or unsubscribe a monitor without `curl`. It's a separate [Astro](https://astro.build) + Tailwind static site (private S3 served by CloudFront, TLS via ACM, DNS in Cloudflare) with its own Terraform stack and CI pipeline. The API base URL is baked in at build time via `PUBLIC_API_BASE_URL`. See [/frontend](./frontend) and [/frontend/infrastructure](./frontend/infrastructure).

## Technologies Used

- [Serverless](https://github.com/serverless/serverless)
- [Serverless Step Functions](https://github.com/serverless-operations/serverless-step-functions)
- [AWS Step Functions](https://aws.amazon.com/step-functions/)
- [Amazon DynamoDB](https://aws.amazon.com/dynamodb/)
- [TypeScript](https://github.com/microsoft/typescript)
- [Node.js](https://github.com/nodejs/node) (built-in `fetch` against the Discogs API)
- [Resend](https://github.com/resendlabs/resend-node)

## Architecture

Users self-register monitors through an HTTP API; registering starts an immediate Step Functions execution for that user. An EventBridge schedule then triggers a dispatcher every twelve hours that lists every registered monitor and starts one isolated execution per user. Both paths start the same state machine.

```
                 POST /monitors                    DELETE /monitors/{username}
                       │                                       │
                       ▼                                       ▼
              ┌──────────────────── registerMonitor Lambda ───────────────────┐
              │  validate + upsert Monitor (PK MONITOR  SK MONITOR#<username>) │
              │  + send confirmation email & start an immediate first run      │
              └───────────────────────────────┬───────────────────────────────┘
                                               ▼
                              DynamoDB (Monitors) + StartExecution

EventBridge (rate: 12h)
        │
        ▼
┌──────────────────────── dispatchMonitors Lambda ───────────────────────┐
│  list all Monitors ──► StartExecution per enabled user                  │
│  input: { username, destinationEmail, discogsToken? }                   │
└───────────────────────────────┬─────────────────────────────────────────┘
                                 ▼  (one execution per user)
┌──────────────────────────────────────────────────────────────────┐
│ Step Functions state machine (Standard, 3 states)                 │
│                                                                   │
│  CheckReleases ──► MoreReleases (Choice) ──done──► SendDigest     │
│   ▲  · read wantlist page by page          │                      │
│   │  · GET /marketplace/stats per release  │                      │
│   │  · compare with stored snapshot        │                      │
│   │  · record alert on change              │                      │
│   └──────────────── not done ──────────────┘                      │
└──────────────────────────────────────────────────────────────────┘
        │                                       │
        ▼                                       ▼
  DynamoDB (single table)              Resend (one digest email
  · Monitor                             of un-notified alerts,
    PK MONITOR SK MONITOR#<username>    then marks them notified)
  · ReleaseStats (last snapshot)
    PK USER#<id> SK RELEASE#<id>
  · PriceAlert (notification ledger)
    PK USER#<id> SK ALERT#<id>
```

Key properties:

- **Small state, any wantlist size.** `CheckReleases` works through the wantlist until its Lambda time budget runs low, then returns a cursor (`{ page, offset }`) and the Choice loops back to it. The execution state never carries the wantlist (that is what used to hit the 256 KB payload limit on a 9,000+ release wantlist).
- **Cheap to run.** No Map state: a run costs about `2 x chunks + 1` state transitions. A chunk covers about 700 releases, so a 600-release wantlist is about 3 transitions per run and a 9,700-release one about 30. Express doesn't fit because the biggest wantlist takes about three hours at the API rate limit.
- **Rate-limit safe.** Requests are paced to one per `DISCOGS_THROTTLE_MS` (1.1 s, just under Discogs' 60/min authenticated limit). When `X-Discogs-Ratelimit-Remaining` drops to 5 or fewer the client pauses for 10 s, and 429s are retried in-process with jittered exponential backoff. If 429s persist, the chunk fails with `DiscogsRateLimited` and Step Functions retries it after a minute, resuming where it left off.
- **Fails fast when retrying won't help.** A 401/403/404 on the wantlist fails the run immediately (`WantlistAccessError`, no retry). A 403/404 on one release's stats skips that release. Step Functions only retries Lambda service errors and `DiscogsRateLimited`, never `States.ALL`.
- **Baseline first.** A release seen for the first time is recorded without alerting, so a new signup isn't flooded.
- **Compared against recent extremes.** Each release keeps a reference: the highest number for sale and the lowest price seen in the last 14 days. A release alerts only when the count goes past that peak, or the price falls at least 5% below that low. A copy that sells and is relisted doesn't alert, and neither does the daily exchange-rate movement in `lowest_price` (`REFERENCE_WINDOW_MS` and `MIN_PRICE_DROP_RATIO` override the defaults).
- **Incremental and idempotent.** Releases checked in the last hour are skipped (so a retried chunk doesn't re-spend API budget). At most one pending alert exists per release; several changes between digests collapse into one entry, and a change that reverses itself (an extra copy sells before the digest) is dropped. `SendDigest` emails un-notified alerts then marks them notified, so a failed send is retried and never loses an alert.

The DynamoDB table is provisioned in [/infrastructure](./infrastructure) via the shared `dynamodb-single-table` module; the Lambdas and state machine are deployed with the Serverless Framework.

## Digest email

Each run with at least one change sends one HTML digest (subject `Discogs Wantlist Digest for <username>`) with a card per changed release: cover thumbnail, artist and title linked to the release's sell page (`https://www.discogs.com/sell/release/{id}`), what changed, and a **View copies for sale** button. A plain-text version is included. All Discogs-sourced text is HTML-escaped and image URLs must be https ([src/digestEmailTemplate.ts](./src/digestEmailTemplate.ts)).

Plain-text version of a digest entry:

```
Khruangbin & Leon Bridges - Texas Sun (2 more for sale and lowest price dropped)
For sale: 2 → 4
Lowest price: 45.00 NZD → 38.50 NZD
https://www.discogs.com/sell/release/14756037
```

Prices are compared only within one currency (Discogs reports `lowest_price` in the token owner's currency).

A digest lists at most 50 releases: ones that had no copies for sale come first, then the biggest price drops, then the most copies added. Any others are counted in a closing line and still marked notified.

## Prerequisites

You need a [Discogs personal access token](https://www.discogs.com/settings/developers) for the shared service token, and a [Resend account](https://resend.com/) for sending email.

## Running locally

### Environment variables

- **DISCOGS_USER_TOKEN** (req): shared Discogs personal access token, used when a monitor has no token of its own
- **RESEND_API_KEY** (req): auth for Resend
- **SENDER_EMAIL** (req): address the digest is sent from via Resend (domain must be verified in Resend)
- **DYNAMODB_TABLE** (opt): single-table name for state. Set automatically when deployed; when unset (e.g. local dev) state is skipped, every release is baselined and nothing alerts
- **DISCOGS_THROTTLE_MS** (opt, default `1100`): minimum gap between Discogs API requests per container
- **CHUNK_TIME_RESERVE_MS** (opt, default `120000`): `CheckReleases` stops starting new requests when less than this much Lambda time is left
- **RECENTLY_CHECKED_MS** (opt, default `3600000`): releases checked more recently than this are skipped
- **STATE_TTL_MS** / **ALERT_TTL_MS** (opt, default 30 days): TTL for `ReleaseStats` / `PriceAlert` rows
- **DEBUG** (opt): if true, enables debug logging to console

**All required environment variables above must be set before running `pnpm run dev`. They can also be set via a .env file.**

E.g. `DISCOGS_USER_TOKEN=YOUR_USER_TOKEN RESEND_API_KEY=YOUR_API_KEY SENDER_EMAIL=you@yourdomain.com pnpm run dev`

### Event variables

In production the scheduled `dispatchMonitors` Lambda builds the workflow input per registered monitor; locally the [test.json](./test.json) payload is passed straight to the `checkReleases` Lambda (see `MonitorRunInput` in [src/interfaces.ts](./src/interfaces.ts)):

```
{
  "username": "YOUR_DISCOGS_USERNAME",
  "destinationEmail": "you@internet.com"
}
```

```
pnpm install
pnpm run dev
```

## Operations

### Diagnosing runs in CloudWatch

Workflow steps emit one-line structured JSON logs. Search by `event`:

`check_chunk_started`, `check_chunk_paused`, `check_run_completed` (with running totals: `checked`, `baselined`, `alerts`, `skippedRecent`, `notFound`, `failed`, `chunks`), `release_alert_recorded`, `release_stats_failed`, `wantlist_unreadable`, `discogs_ratelimit_low`, `digest_send_attempted`, `digest_send_failed`, `digest_send_succeeded`, `digest_mark_notified_succeeded`

The execution output also carries the run totals. Logs never include tokens, headers or email addresses.

### History

Until December 2026 the monitor discovered individual listings by reading Discogs sell pages (first the `mplistrss` RSS feed, then the HTML sell page through a browser-TLS client). Cloudflare began refusing those requests (HTTP 403 on every release), and working around bot protection isn't something this project does, so it moved to the official API and its count and lowest-price data. Rows left in DynamoDB by the old design (`LISTING#` rows, `RELEASE#` rows with `lastSeenListingIds`) are ignored or overwritten and expire via TTL.

## Testing

```bash
pnpm run test        # vitest unit tests (API client, change detection, chunked run, digest, email)
pnpm run typecheck   # tsc --noEmit
pnpm run lint        # tslint
pnpm run verify:package  # packages and inspects the generated ASL
LIVE_SMOKE=1 DISCOGS_USER_TOKEN=... pnpm exec vitest run test/liveSmoke.test.ts  # two live API calls
```

## Deployment/Infrastructure

The Terraform in [/infrastructure](./infrastructure) provisions the CI/CD pipeline (CodeBuild project + webhook + IAM role), the DynamoDB single table, and the SSM parameters the app reads — all composed from the shared [`terraform-modules`](https://github.com/jch254/terraform-modules) (`codebuild-project`, `codebuild-terraform-role`, `dynamodb-single-table`, `ssm-parameter-placeholder`). The Lambdas and Step Functions state machine are deployed with the Serverless Framework (`pnpm run deploy`).

Day-to-day, pushing to `master` triggers CodeBuild, which runs [buildspec.yml](./buildspec.yml): `terraform apply` (infra) then `pnpm run deploy` (app). The pipeline is self-managing because the CodeBuild project that runs it is itself defined in this Terraform — so the **very first** deploy has to be bootstrapped by hand (see below).

The SSM parameters are created as placeholders by Terraform; set their real values out-of-band (console/CLI) before the first scheduled run — Terraform won't overwrite them on later applies:

- `/discogs-market-monitor/discogs_user_token` (SecureString)
- `/discogs-market-monitor/resend_api_key` (SecureString)
- `/discogs-market-monitor/sender_email`
- `/discogs-market-monitor/username`, `/discogs-market-monitor/ships_from`, `/discogs-market-monitor/destination_email` (legacy single-user params, no longer read by the app)

### First deploy (bootstrap)

The CI pipeline can't deploy itself the first time, so run these once locally with AWS credentials for the target account:

**Prerequisites (exist outside this repo):**

- Terraform remote-state S3 bucket (`jch254-terraform-remote-state`)
- A GitHub source credential imported into CodeBuild (`aws codebuild import-source-credentials`) so the webhook can register
- A Resend account with a verified sender domain

**Steps:**

1. **Infra** — from [/infrastructure](./infrastructure):

   ```bash
   terraform init \
     -backend-config 'bucket=jch254-terraform-remote-state' \
     -backend-config 'key=discogs-market-monitor' \
     -backend-config 'region=ap-southeast-2'
   terraform apply
   ```

   This creates the CodeBuild project + webhook + IAM role, the DynamoDB table, and the placeholder SSM parameters.

2. **Set the SSM parameter values** (the token, Resend key and sender email above) via console/CLI.

3. **App** — from the repo root:

   ```bash
   pnpm install
   pnpm run deploy
   ```

   Note the `httpApi` endpoint in the deploy output — it's the API host used for signups and the frontend's `PUBLIC_API_BASE_URL`.

After this, every push to `master` redeploys automatically via CodeBuild. The signup UI is a separate stack — see [/frontend/infrastructure](./frontend/infrastructure).

The first run for a monitor records a baseline for every release without emailing; later runs email only changes.
