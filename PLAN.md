# PDF sharing service: Cloudflare implementation plan

This records the original PDF-only launch plan. See the [README](README.md) for
current file sharing behavior and deployment steps.

## Product requirements

- Anyone can upload a PDF without an account.
- Each upload receives an unguessable public link and a downloadable QR code encoding that link.
- Opening the public link returns the PDF directly, with no surrounding page, branding, or custom viewer. The browser controls whether to display or download it.
- PDFs expire exactly seven days after upload. Views and downloads do not extend expiration.
- The upload confirmation includes the expiration time and a private link for early deletion.
- Initial maximum file size: 25 MiB. Anyone holding a public link can access its PDF until deletion or expiration.

## Maintainability and scope

Simplicity and low operational overhead are design requirements. Keep one application Worker, one private R2 bucket, one D1 database, and one hourly Cron Trigger per environment. With custom domains, the same Worker handles both hostnames and the scheduled handler. The current account has no visible DNS zones, so deployment uses two workers.dev hostnames and a tiny forwarding Worker for the PDF origin. It contains no business logic or storage and forwards through a service binding to the main application.

- Use plain HTML/CSS and a small TypeScript frontend. No React/Next.js, server framework, ORM, queues, microservices, or custom PDF viewer is needed for this scope.
- Use direct Cloudflare bindings and a few explicit SQL statements. Keep dependencies limited to a maintained QR library, a PDF validation library if suitable, and development/test tooling.
- Keep modules small and organized around upload, delivery, deletion, and cleanup. Share expiration and authorization checks rather than duplicating them.
- Store configuration in one Wrangler file and schema changes in numbered SQL migrations. Commit a lockfile and document the supported Node version.
- Provide standard commands for local development, type checking, tests, migrations, and deployment. Document bindings, secrets, setup, cleanup retries, and operator deletion in a short README/runbook.
- Prefer built-in Cloudflare observability and manual operator actions at low volume. Add infrastructure only when a measured limitation requires it.
- Keep focused tests for expiry boundaries, byte ranges, deletion authorization, and partial failures. Avoid elaborate test infrastructure or broad abstractions.

## Cloudflare architecture

All hosted application infrastructure runs on Cloudflare; no external database, storage provider, server, or scheduled-job service is required.

| Responsibility | Cloudflare service |
| --- | --- |
| Upload website | Workers Static Assets, with a TypeScript frontend |
| Upload, deletion, and PDF delivery APIs | One application Worker, plus a minimal PDF-host forwarder when using workers.dev |
| Private PDF objects | R2, accessed through Worker bindings |
| File metadata | D1 |
| Periodic deletion | Workers Cron Triggers |
| Upload bot protection | Turnstile, validated by the upload Worker |
| Abuse controls | Workers rate limiting bindings and applicable Cloudflare WAF rules |
| DNS and HTTPS | Cloudflare DNS and managed TLS |
| Operational visibility | Workers Logs and Cloudflare metrics |

Use Wrangler for local development, bindings, migrations, and deployment. Generate QR codes in the browser with a bundled library; do not send links to a third-party QR service.

Use separate origins, such as `share.example.com` for the website/API and `pdf.example.com` for PDF delivery. The delivery origin must set no application cookies. Keep the R2 bucket private, disable public bucket URLs, and expose objects only through the Worker so every request checks expiration. Route the PDF hostname exclusively to delivery handlers and never fall back to the upload website on that hostname.

## Upload and metadata

1. The visitor selects or drops a PDF and completes Turnstile as needed.
2. `POST /api/uploads` validates the Turnstile token, applies rate limits, and enforces the size limit while reading the body, including when Content-Length is absent or incorrect.
3. Validate the PDF signature and structure with a Worker-compatible parser. Reject malformed or unsupported files. Validation is not a guarantee that a PDF is harmless; do not claim malware scanning unless implemented.
4. Generate a public ID using at least 128 bits of cryptographic randomness, plus an independent high-entropy deletion token. Never derive IDs from filenames or sequential database keys.
5. Write the file to R2 under an opaque key, then insert its D1 metadata. Handle partial failures with compensating deletion and orphan reconciliation; R2 and D1 do not share a transaction.
6. Return the public URL, expiration timestamp, and private deletion link. Show a copy button and downloadable QR image on the confirmation screen. Explain that the deletion link should be kept private.

D1 metadata includes public ID, object key, safe display filename, byte size, creation time, expiration time, deletion-token hash, and lifecycle state. Index expiration time for cleanup. Set expiration to the successful upload's creation time plus 604,800 seconds, using server UTC time.

Keep raw deletion tokens out of D1 and logs. Put the token in the deletion page URL fragment, then have that page send it in a POST body after an explicit delete action. GET requests and link previews must never delete files.

## Direct PDF delivery

`GET https://pdf.example.com/p/:id` and HEAD requests first check D1 metadata and the current server time, then read R2. Do not redirect to a public or presigned storage URL.

- Return `Content-Type: application/pdf`.
- Return `Content-Disposition: inline` with a safely encoded filename.
- Return `X-Content-Type-Options: nosniff` and `Cache-Control: private, no-store`.
- Support byte ranges, including correct 206, Content-Range, Accept-Ranges, and 416 responses; HEAD returns matching headers without a body.
- Stream file bytes from R2 rather than buffering the entire response in Worker memory.
- Return 404 for unknown IDs and 410 Gone for known expired or deleted IDs. Keep minimal tombstones for a documented bounded period so cleanup does not immediately turn 410 responses into 404 responses.
- Never include the upload website or a custom viewer in a successful PDF response.

Do not cache these routes in the Cloudflare CDN or Cache API. Every new request must pass the expiry/deletion check. A PDF already downloaded or loaded in a viewer cannot be remotely revoked; expiration prevents subsequent server access.

## Expiration and early deletion

- Enforce expiration on every delivery request, independently of scheduled cleanup.
- Run an hourly Cron Trigger to delete expired R2 objects in bounded batches and update D1 lifecycle state. Retry failures idempotently and report persistent cleanup failures.
- Expiration blocks access at seven days even if physical cleanup is delayed. Under normal operation, object removal follows within the next hourly cleanup run.
- Early deletion validates the private token and marks the record inaccessible before attempting R2 deletion. Failed storage deletion is retried by cleanup.
- Reconcile orphan objects and incomplete uploads. Add an R2 lifecycle rule as a storage backstop only if its timing cannot delete active files prematurely; it is not the access-expiration mechanism.

## Abuse controls and operations

- Apply upload rate limits, per-file limits, a configurable storage budget, and an emergency upload-disable switch. Rate limits are abuse mitigation, not exact global accounting. Reuse D1 metadata to measure stored bytes; defer complex per-user quota accounting because there are no accounts.
- Start with restrictive CORS and allow only the upload website where cross-origin requests are necessary.
- Publish an abuse contact and document a Wrangler-based operator removal procedure that marks a record inaccessible and deletes its R2 object. Use Cloudflare Email Routing for the contact address if needed. Defer an abuse-report database, admin dashboard, and Cloudflare Access integration until volume justifies them.
- Redact public IDs, deletion tokens, and document contents from logs where possible. Define a short retention period for operational logs and tombstones.
- Monitor upload failures, delivery failures, stored bytes, cleanup backlog, and request volume. Set Cloudflare budget notifications where available.
- Configure production and development R2/D1 resources separately. Use platform bindings and securely configured secrets; never commit credentials.
- Verify selected Cloudflare plan limits, request-size limits, Worker CPU/memory limits, and pricing before launch. Turnstile and any WAF challenge must not inject an HTML challenge into normal PDF delivery.

## Implementation sequence

1. Scaffold the small frontend and single TypeScript Worker with Wrangler configuration, local R2/D1 bindings, and initial D1 migrations.
2. Implement validation, upload persistence, metadata, compensation on failure, and the confirmation page with QR download.
3. Implement the PDF hostname routes in the same Worker with streaming, ranges, HEAD, and expiration checks.
4. Add token-protected early deletion, scheduled cleanup, tombstones, and reconciliation.
5. Add Turnstile, simple budget controls, rate limits, an abuse contact, and the documented operator removal procedure.
6. Validate locally and in a Cloudflare staging environment, then configure production domains and deploy after deployment authorization.

## Acceptance checks

- A valid anonymous upload produces a working public link, correct expiration time, deletion link, and downloadable QR encoding the exact public URL.
- Invalid, oversized, malformed, and interrupted uploads fail without leaving accessible files or unbounded orphan storage.
- A shared link returns PDF bytes and appropriate headers without an HTML wrapper. Verify desktop and mobile browser behavior, acknowledging that user/browser settings may download the file.
- Full GET, HEAD, valid ranges, unsatisfiable ranges, missing files, and storage failures produce correct responses.
- Requests immediately before expiration work; requests at or after expiration return 410. Range and HEAD requests cannot bypass this check. Viewing does not extend retention.
- Deletion requires the correct token and an explicit POST; GET, incorrect tokens, and link previews cannot delete files.
- Cleanup tolerates retries and partial storage/database failures; expired objects are removed and tombstones are eventually purged.
- Direct bucket access is unavailable, delivery routes bypass caching, and application cookies are absent from the PDF origin.
- Run type checks, relevant automated Worker tests with a controllable clock, frontend tests, and staging smoke tests using actual R2/D1 bindings and a scheduled cleanup invocation.

## Launch prerequisites

A Cloudflare Workers Paid account, R2/D1 resources, Workers deployment access, Turnstile keys, and an abuse contact address. A custom domain is optional: workers.dev hostnames plus a minimal service-binding forwarder provide separate origins without domain registration. Select concrete domains, budget/quota thresholds, and log/tombstone retention before production launch. No account system is needed for uploaders or readers.
