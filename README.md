# Quickshare

Anonymous file sharing on Cloudflare. Upload a file, copy its random public link,
then download a QR code. The link opens supported formats in the browser's own
viewer and downloads other formats. Links expire **seven days after upload**.

One TypeScript Worker serves the website, APIs, files, and hourly cleanup. A tiny
forwarding Worker gives files a separate hostname. R2 holds private files; D1
holds metadata. There is no server to maintain, account system, frontend
framework, ORM, or queue.

## Privacy

Quickshare uses Cloudflare Turnstile to protect file uploads from automated
abuse. Verification can run in the background without a visible prompt.
For details about how Cloudflare processes information during verification,
see the [Cloudflare Turnstile Privacy Addendum](https://www.cloudflare.com/turnstile-privacy-policy/).

## Local development

Use Node 24 (see `.nvmrc`) and npm:

```sh
npm ci
npm run db:local
npm run dev
```

Open the local address printed by Wrangler. Local development uses isolated
D1/R2 storage and accepts the same origin for the website and files. It bypasses
Turnstile **only** when `LOCAL_DEV=true` and APP_ORIGIN is an HTTP loopback
address. This flag must never be enabled in deployed environments. No account
or secrets are needed for local development. Restart `npm run dev` after editing
frontend files to bundle the frontend again. Worker changes reload automatically.

```sh
npm run typecheck       # Check Worker and browser TypeScript separately
npm test                # Worker integration tests against local D1 and R2
npm run build           # Bundle frontend assets into dist/
npm run check           # All of the above
npm run test:browser     # Real Chromium upload, QR decode, viewing, download, and deletion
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

| Environment | Website | File hostname |
| --- | --- | --- |
| Production | https://filesharen.app | https://files.filesharen.app (configured on production rollout) |
| Staging | https://pdfshare-staging.empty-mouse-f437.workers.dev | https://staging-files.filesharen.app |

**Current activation state: Workers Paid activated; uploads enabled.** The account
has the $5/month Workers Paid subscription, plus any usage over its allowances.
Both environments use the configured 1,000 ms CPU limit. `UPLOADS_ENABLED` is
managed separately in each Worker's Cloudflare dashboard settings. Turnstile remains required outside local development.
Choose a file and complete verification to enable the sharing button.

Each environment has a separate private R2 bucket, migrated D1 database, Turnstile
widget and Worker secret, and hourly cleanup schedule. Resource IDs and public
site keys are recorded in `wrangler.jsonc`; secret values are stored only in
Cloudflare. Public R2 access and Worker preview URLs are disabled. Storage budgets
are 1 GiB staging and 10 GiB production. An abuse email has not been supplied, so
`ABUSE_EMAIL` is empty and the contact link stays hidden; configure a working
contact address before broader promotion.

Production uses a separate Invisible widget for the iOS app and share extension.
Keep its public `TURNSTILE_IOS_SITE_KEY` and encrypted `TURNSTILE_IOS_SECRET_KEY`
on the application Worker. The app loads `/api/ios/verification` and submits to
`/api/ios/uploads`. The website and older app versions continue to use
`/api/uploads` with the original widget. Both routes require the configured
hostname and the `upload` action.

Set `SUPPORT_URL` to your HTTPS Buy Me a Coffee profile URL and `FEEDBACK_EMAIL`
to a public feedback mailbox in each environment's Wrangler vars. These values are
public. Each footer link stays hidden until its value is configured; abuse reports
continue to use the separate `ABUSE_EMAIL` setting.

GitHub Actions runs the web and Worker checks and Chrome browser tests on
pull requests and pushes to `main`. After a passing push to `main`, the workflow
applies pending production D1 migrations and deploys both production Workers.
Direct pushes also deploy. Staging stays manual.

Set the repository Actions secret `CLOUDFLARE_API_TOKEN` before merging.
Scope it to the configured account and filesharen.app zone for Workers scripts,
custom domains, routes and D1 migrations. The account ID is in the Wrangler
configs. Only the production deployment step receives the token. If a deployment
fails, correct the cause and rerun the failed job for the current main commit.
Review migrations for compatibility with the running Worker before merging.

To validate and update a deployment manually:

1. Authenticate Wrangler using the existing secure environment token (or
   `npx wrangler login` on your own machine). Do not commit credential values.
2. Confirm `UPLOADS_ENABLED=true` in staging for upload checks, then run:

   ```sh
   npm ci
   npm run check
   npm run test:browser
   npm run db:staging
   npm run deploy:staging
   ```

3. Verify real anonymous uploads with Turnstile. Open a PDF and a ZIP from their
   public links or QR codes to check inline viewing and downloading, then remove
   the samples via their private links. Confirm actual Cron executions in
   Cloudflare.
4. Confirm `UPLOADS_ENABLED=true` in production for normal operation, then run:

   ```sh
   npm run db:production
   npm run deploy:production
   ```

5. Repeat a small production smoke test and remove its file.

**Pause or resume uploads:** In Cloudflare, open Workers & Pages, select `pdfshare`
for production (or `pdfshare-staging` for staging), and edit the text variable
`UPLOADS_ENABLED` under Settings → Variables and Secrets. Set it to `false` to
pause or `true` to resume, then deploy/save the resulting Worker version in the
dashboard. Existing links remain available until expiry or deletion. Each Worker
must have this variable configured: a missing or non-`true` value pauses uploads.
It is intentionally omitted from remote Wrangler vars; `keep_vars` preserves
dashboard-managed variables across Wrangler deployments. Local development keeps
its own `true` setting. Other dashboard-managed variables are also preserved, so
remove obsolete ones explicitly in the dashboard.

Apply migrations before deploying the new application code. Migration
`0002_file_content_type.sql` adds a nullable column. Existing PDFs keep their
links and the Worker treats their missing content type as `application/pdf`.
Once other formats have been uploaded, a rollback must keep the MIME-aware file
handler so those links continue to work.

Deploy commands update the main Worker first, then the file-host forwarding Worker
from `wrangler.pdf.jsonc`. The forwarder has only a service binding to the main
application; it owns no storage, secrets, or business logic. Both deployments share
the account's Workers plan.

New uploads return `https://<website-origin>/<code>`, where `<code>` is a random
five-character uppercase letter and digit code. The website accepts GET and HEAD
for that path, resolves the internal ID, and redirects,
without caching, to `https://<file-origin>/p/<id>`. Copy and QR controls use that
website link. The legacy workers.dev file hostname remains bound to the forwarding
Worker so existing `/p/<id>` and compact-code links retain their normal expiry and
deletion behavior. Keep R2 private and preserve existing resources and expiration
metadata.

Do not configure Cache Everything, Cache API entries, Workers caching, HTML bot
challenges, or Access login pages on the file origin. File delivery must invoke the
Worker and check D1 every time. Upload-only WAF rules are optional; application
rate limiting and Turnstile are already included. Workers assets run through the
Worker to enforce hostname isolation and security headers, so website asset
requests also count as Worker invocations in this configuration.

## Behavior and limits

- Uploads can contain any non-empty file up to 25 MiB. The Worker enforces the
  limit while reading the body even without a trustworthy Content-Length.
  Requests send raw file bytes with an optional URL-encoded `X-File-Name` header.
- The Worker can serve PDF, PNG, JPEG, GIF, WebP, AVIF, BMP, ICO, WAV, FLAC, MP3,
  MP4, Ogg, WebM, and UTF-8 plain text inline. The browser's settings and codec
  support determine playback or display. Other files, including ZIP, HTML, and
  SVG, download as attachments. Detection checks signatures and text encoding
  and leaves file parsing to the browser. The app does not scan for malware.
- IDs have 128 random bits and private deletion tokens have 256. The Worker
  stores only token hashes. Anyone with a public link can open or download its
  file. Share links are marked noindex.
- The file hostname serves `/p/<id>` links. The former workers.dev hostname also
  serves previously-issued compact-code and `/p/<id>` links. Responses stream R2
  bytes with no-store, nosniff, HEAD, and single byte-range support. Multiple
  ranges receive 416. If-Range falls back to the full file.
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

- Local checks cover Worker integration tests, type checks, the frontend build,
  and Chromium upload, QR, inline viewing, downloads, and deletion.
- The original PDF-only deployment used disposable staging data to verify
  Cloudflare R2/D1 delivery, byte ranges, HEAD, expiration, physical deletion,
  and file-origin isolation. The fixture was removed afterwards.
- During that rollout, Chromium confirmed that production had uploads enabled,
  local mode disabled, and button guidance visible. Uploads without verification
  returned 400.
- Live automated upload testing could not complete Turnstile verification: the
  test browser received challenge error 600010. A successful anonymous upload
  through real Turnstile has not been confirmed by automation. Complete the
  visible verification checkbox in a normal browser for the final manual check;
  do not disable production bot protection to make an automated test pass.

## Operations runbook

**Abuse:** The footer links to the configured abuse email. Use an existing mailbox;
Cloudflare Email Routing can forward that address without hosting another service.
Do not forward file contents into logs. Get the public ID from the redirect or a
legacy `/p/<id>` link. For a compact link, look up the internal ID by `public_code`
in D1, then run this credentialed operator command:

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
cleanup counts, not filenames, IDs, URLs, tokens, or file bytes. Automatic invocation
logs are disabled and logs are sampled at 10%. Cloudflare's own infrastructure
analytics may still include request URLs. Use short log retention (at most seven
days where configurable); avoid external log drains unless needed. Use Workers
metrics for request/error volume, R2 metrics for storage/operations, and D1 metrics
for queries. Keep dependency updates small and run the checks before deployment.

**Recovery:** R2 data and D1 metadata must stay together. Do not restore D1 to an
older state without checking for orphaned R2 objects and respecting the original
expiration times. Cleanup must not re-enable expired or deleted links. Migrations
are additive; avoid deleting the database to apply schema changes in production.
