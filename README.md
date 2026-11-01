# PDFshare

Anonymous PDF sharing on Cloudflare. Upload a PDF, copy its random public link,
then download a QR code. The link returns the PDF directly to the browser's own
viewer. PDFs stop being accessible **seven days after upload**.

One TypeScript Worker serves the website, APIs, PDFs, and hourly cleanup. A tiny
forwarding Worker gives PDFs a separate workers.dev hostname, without needing a
custom domain. R2 holds private files; D1 holds metadata. There is no server to
maintain, account system, frontend framework, ORM, or queue.

## Local development

Use Node 24 (see `.nvmrc`) and npm:

```sh
npm ci
npm run db:local
npm run dev
```

Open the local address printed by Wrangler. Local development uses isolated local
D1/R2 storage, accepts the same origin for website and PDFs, and bypasses Turnstile
**only** when `LOCAL_DEV=true` and APP_ORIGIN is an HTTP loopback address. This flag
must never be enabled in deployed environments. No account or secrets are needed
for local development. Restart `npm run dev` after editing frontend files; the
frontend is bundled before startup. Worker changes reload automatically.

```sh
npm run typecheck       # Check Worker and browser TypeScript separately
npm test                # Worker integration tests against local D1 and R2
npm run build           # Bundle frontend assets into dist/
npm run check           # All of the above
npm run test:browser     # Real Chromium upload, QR decode, viewing, and deletion
```

The browser smoke test starts its own local Wrangler instance on port 8791,
applies local migrations, uses isolated temporary storage, and shuts down after
completion. It requires Chromium: set `CHROMIUM_PATH` if it is not installed at
`/usr/bin/chromium`. The Worker test suite builds assets automatically.

Invoke cleanup on the local development server with:

```sh
curl 'http://localhost:8787/__scheduled?cron=0+*+*+*+*'
```

Local tooling needs permission to listen on loopback ports. In restricted cloud
workspaces, use the platform's approved command execution path. If the tool cannot
write its default config directory, set `XDG_CONFIG_HOME` to a writable directory.

## Cloudflare deployment

Staging and production infrastructure are provisioned in Cloudflare:

| Environment | Website | PDF hostname |
| --- | --- | --- |
| Production | https://pdfshare.empty-mouse-f437.workers.dev | https://pdfshare-files.empty-mouse-f437.workers.dev |
| Staging | https://pdfshare-staging.empty-mouse-f437.workers.dev | https://pdfshare-files-staging.empty-mouse-f437.workers.dev |

**Current activation state: Workers Paid activated; uploads enabled.** The account
has the $5/month Workers Paid subscription, plus any usage over its allowances.
Both environments use the configured 1,000 ms CPU limit for PDF validation and
`UPLOADS_ENABLED=true`. Turnstile remains required outside local development.
Choose a PDF and complete the verification before the sharing button becomes
available; the page displays a status hint explaining either prerequisite.

Each environment has a separate private R2 bucket, migrated D1 database, Turnstile
widget and Worker secret, and hourly cleanup schedule. Resource IDs and public
site keys are recorded in `wrangler.jsonc`; secret values are stored only in
Cloudflare. Public R2 access and Worker preview URLs are disabled. Storage budgets
are 1 GiB staging and 10 GiB production. An abuse email has not been supplied, so
`ABUSE_EMAIL` is empty and the contact link stays hidden; configure a working
contact address before broader promotion.

To validate and update a deployment:

1. Authenticate Wrangler using the existing secure environment token (or
   `npx wrangler login` on your own machine). Do not commit credential values.
2. Keep `UPLOADS_ENABLED=true` in staging for upload checks, then run:

   ```sh
   npm ci
   npm run check
   npm run test:browser
   npm run db:staging
   npm run deploy:staging
   ```

3. Verify a real anonymous upload with Turnstile, scan the QR code, check browser
   viewing, and use the private deletion link. Confirm actual Cron executions in
   Cloudflare. Local tests do not substitute for remote upload verification.
4. Keep `UPLOADS_ENABLED=true` in production for normal operation, then run:

   ```sh
   npm run db:production
   npm run deploy:production
   ```

5. Repeat a small production smoke test and remove its document. Set
   `UPLOADS_ENABLED=false` and redeploy to pause uploads again if needed.

Deploy commands update the main Worker first, then the PDF-host forwarding Worker
from `wrangler.pdf.jsonc`. The forwarder has only a service binding to the main
application; it owns no storage, secrets, or business logic. Both deployments share
the account's Workers plan. The current account has no visible DNS zones, so the
service uses Cloudflare-provided HTTPS hostnames and requires no purchased domain.

To move to a custom domain later, configure website and PDF custom-domain routes
on the main Worker, update APP_ORIGIN/PDF_ORIGIN, and update Turnstile's allowed
hostname. One Worker can then serve both origins directly; the forwarding Workers
can be retired. Keep R2 private and preserve existing resources and expiration
metadata. Existing shared URLs need their original hostname maintained until all
files issued there have expired.

Do not configure Cache Everything, Cache API entries, Workers caching, HTML bot
challenges, or Access login pages on the PDF origin. PDF delivery must invoke the
Worker and check D1 every time. Upload-only WAF rules are optional; application
rate limiting and Turnstile are already included. Workers assets run through the
Worker to enforce hostname isolation and security headers, so website asset
requests also count as Worker invocations in this configuration.

## Behavior and limits

- Maximum file size is 25 MiB, enforced while reading the body even without a
  trustworthy Content-Length. Requests send raw PDF bytes, not multipart data.
- PDF validation uses pdf-lib to parse unencrypted documents with 1–2,000 pages,
  plus PDF header/EOF checks. It does not sanitize documents or scan malware.
  Some unusual PDFs may be rejected. The Worker CPU ceiling is 1,000 ms; a
  pathological input can exceed CPU or memory limits and be terminated by the
  platform. Normal maximum-size PDFs should be verified in staging before launch.
- IDs have 128 random bits; private deletion tokens have 256. Only token hashes
  are stored. Anyone with a public link can view its file; this is not confidential
  storage. Share links are marked noindex, but cannot be kept private once shared.
- The PDF hostname serves only PDF paths. Responses stream R2 bytes with inline
  disposition, no-store, nosniff, HEAD, and single byte-range support. Multiple
  ranges receive 416; If-Range falls back to the full file. Browser settings and
  device support decide whether to display or download a PDF.
- At expiry, GET/HEAD/range requests return 410 even before cleanup. A previously
  downloaded copy or already-open viewer cannot be revoked.
- Private delete links keep the token in the URL fragment, not query strings.
  Opening one does nothing until the user presses Delete. The fragment is removed
  from the address bar; keep the original link somewhere safe if you need to retry
  after closing/reloading the page. Tokens are discarded after confirmed storage
  deletion, so reuse of a completed deletion link may report it is unavailable.
- Cleanup runs hourly, removes up to 200 due files per invocation, and retries
  failed deletes. Storage removal normally follows in the next hour; a backlog
  or outage delays physical deletion but never extends public access.
- Minimal tombstones survive seven days after confirmed physical deletion, then
  are purged. Links return 410 while a tombstone exists, then 404.
- Abandoned reservations older than one hour are deleted. A cursor-based R2 sweep
  checks up to 100 objects each hour for metadata-less objects older than one hour.
  It eventually covers the bucket without a full scan every hour. There is no R2
  lifecycle rule that could delete active uploads early.

## Validation status

- 18 Worker integration tests, type checks, the frontend build, and the full local
  Chromium upload/QR/view/delete smoke test pass.
- Disposable staging data verified real Cloudflare R2/D1 delivery, byte ranges,
  HEAD, expiration, physical deletion, and PDF-origin isolation. The fixture was
  removed afterwards.
- Production was checked in Chromium: uploads are enabled, local mode is off,
  button guidance appears, and uploads without verification return 400.
- Live automated upload testing could not complete Turnstile verification: the
  test browser received challenge error 600010. A successful anonymous upload
  through real Turnstile has not been confirmed by automation. Complete the
  visible verification checkbox in a normal browser for the final manual check;
  do not disable production bot protection to make an automated test pass.

## Operations runbook

**Abuse:** The footer links to the configured abuse email. Use an existing mailbox;
Cloudflare Email Routing can forward that address without hosting another service.
Do not forward document contents into logs. Get the public ID from `/p/<id>` and
run this credentialed operator command:

```sh
npm run remove -- production <public-id>
# Or: staging / local. Local revokes access; trigger local cleanup afterwards.
```

The command marks the D1 record inaccessible before removing R2 data. If storage
deletion fails, Cron retries automatically. Bucket names in the helper follow
`pdfshare-<environment>`; update the helper if you rename the configured buckets.
No publicly reachable administrator endpoint exists.

**Cleanup failures:** Check the structured `cleanup` log for `failures`, `backlog`,
and `bytes`. An invocation fails when any deletion fails, leaving rows for retry.
Verify R2/D1 bindings, inspect the Cloudflare error, restore service, then let Cron
retry. Increase the batch or Cron frequency only if measured backlog requires it.
Keep batches within Cloudflare subrequest limits. To inspect counts manually:

```sh
npx wrangler d1 execute DB --env production --remote --command "SELECT status, COUNT(*) AS files, SUM(size) AS bytes FROM files GROUP BY status"
```

**Spending:** R2 Standard has no egress charge and no minimum storage duration;
do not use Infrequent Access for seven-day files. At steady traffic, average
stored bytes are approximately monthly uploaded bytes × 7/30, plus cleanup lag.
Budget approximately $5–$10/month at modest usage, excluding the domain and tax.
Cloudflare included allowances are account-wide. Storage reservation is a hard
application limit; rate limits are per-location abuse mitigation, not an exact
global upload quota. Request/CPU charges are not capped by the storage budget.
Set available billing notifications, review usage, and use the upload-disable
switch during abuse. Notifications are not a spending cap.

**Logs and privacy:** Application logs contain event codes, byte counts, and
cleanup counts, not filenames, IDs, URLs, tokens, or PDF bytes. Automatic invocation
logs are disabled and logs are sampled at 10%. Cloudflare's own infrastructure
analytics may still include request URLs. Use short log retention (at most seven
days where configurable); avoid external log drains unless needed. Use Workers
metrics for request/error volume, R2 metrics for storage/operations, and D1 metrics
for queries. Keep dependency updates small and run the checks before deployment.

**Recovery:** R2 data and D1 metadata must stay together. Do not restore D1 to an
older state without checking for orphaned R2 objects and respecting the original
expiration times. Cleanup must not re-enable expired or deleted links. Migrations
are additive; avoid deleting the database to apply schema changes in production.
