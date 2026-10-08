# Feast Attendance System — Agent Instructions

## Project context

This repository runs a production attendance PWA. The current production path is Cloudflare Pages → `functions/api/rpc.js` → Google Apps Script (GAS) → Google Sheets/Drive. The intended destination is a dedicated Cloudflare API Worker backed by D1, private R2, Queues, and Cron.

Read these documents before changing migration-related code:

- `ROADMAPCLOUDFLAREMIGRATIONS.md`
- `docs/cloudflare-migration/01-architecture-and-folders.md`
- `docs/cloudflare-migration/02-data-model.md`
- `docs/cloudflare-migration/03-cutover-and-validation.md`

`README.md` documents current behavior, deployment commands, and legacy hazards.

## Non-negotiable migration guardrails

- Google Apps Script, Google Sheets, and Google Drive remain the production source of truth until an explicitly approved cutover. Do not introduce permanent dual-write.
- Never modify production routing, `GAS_EXEC_URL`, live Pages/Workers deployments, Google Sheets, Google Drive, Apps Script deployments, or Cloudflare secrets/resources without explicit user approval in the current task.
- Keep D1 as the relational source of truth, R2 private for blobs only, and cache/KV non-authoritative.
- Do not expose R2 buckets publicly, log passwords/tokens/full GPS coordinates/medical content, or commit secrets, exports containing PII, or Cloudflare resource IDs.
- All business mutations, scheduled work, Queue consumers, imports, and file lifecycle operations must be idempotent. Use D1 transactions and unique constraints as the primary concurrency control.
- Preserve the existing `/api/rpc` contract during the transition unless a task explicitly includes a reviewed frontend contract change.

## Working rules

- Inspect the relevant implementation and tests before editing. Prefer `rg` / `rg --files` for discovery and `apply_patch` for edits.
- Keep the existing frontend partial order intact: `js-core` → `js-pwa` → `js-services` → `js-pages-a` → `js-pages-b` → `js-pages-c` → `js-routes` → `js-boot`.
- Treat `Setup.gs` as destructive: never run it against an existing spreadsheet.
- Do not run deployment, migration, provisioning, secret-rotation, or destructive commands unless the user has explicitly approved the exact target and environment.
- For Cloudflare migration work, use sanitised fixtures only in local/development. Any Google extraction must be read-only and produce a reviewable manifest plus exception report.
- Add or update tests for behavior changes. At minimum run the narrowest relevant test/build command and report commands and outcomes.
- If requirements require a business choice (retention, exact GPS policy, immutable payslip PDFs, roster snapshot policy, external services), document the choice as a blocker rather than inventing policy.

## Definition of ready for an approval gate

Before asking to provision Cloudflare resources or cut over traffic, provide: changed files, tests/build results, the exact resource list and environment, rollback impact, data/PII handling, and the user action required. Do not make the external change while presenting that gate.
