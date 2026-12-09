---
name: stage-pr
description: Implement the user's requested Quickshare change, verify it, deploy it to staging, and open or update a pull request against main. Use when the user invokes $stage-pr or asks for this complete workflow.
---

# Stage and pull request

Treat the user's accompanying message as the requested change. Carry it through implementation, staging deployment, and a pull request to `main`.

1. Inspect the repository, existing changes, current branch, and current `main` before editing. Preserve unrelated work. Start a task branch from current `main` when appropriate; do not overwrite another checkout's changes.
2. Implement the request, then run `npm run check` and, when relevant to the browser flow, `npm run test:browser`. Resolve failures or report a real blocker.
3. Deploy only to staging. Apply pending staging D1 migrations with `npm run db:staging` before `npm run deploy:staging` when the change requires them. Check the staging site and the changed behavior as far as practical. Do not bypass Turnstile or claim a live upload was verified if it wasn't.
4. Commit the task's changes, push the branch, and open a PR against `main` or update the existing PR for that branch. Include a concise description, migration notes when relevant, and validation. Do not merge the PR or deploy to production unless separately requested.
5. In the final response, always show a clickable Markdown link to the verified staging site, labeled "Staging", alongside the PR link. Use the actual deployed staging URL (including the relevant route when useful); if staging was not successfully deployed, say so instead of presenting the link as the completed result. Identify any failed checks, incomplete verification, or deployment blockers. Never include credentials in output or commits.

If a required permission or credential is unavailable, complete the independent work and explain the blocker. Follow the user's explicit instructions when they differ from this workflow.
