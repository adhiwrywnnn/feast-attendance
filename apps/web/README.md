# Feast Attendance React frontend

This folder is an isolated Vite build target for the incremental React and
TypeScript migration. Its `dist/` is separate from the root Pages build; the
root `build.mjs`, root `dist/`, production routing, and GAS bridge remain the
production path.

## Current slice

- The login form reuses the existing Feast stylesheet and inline SVG icon set.
- The dashboard reads the current `getDashboardData` RPC response. The Worker
  source implements the bounded dashboard/core/notification/today-shift reads
  against synthetic D1 data; no production route is changed.
- Announcements support list, detail modal, and mark-as-read using the legacy
  `listAnnouncements`, `markAnnouncementRead`, and unread-count RPCs. The
  backend sanitizes announcement rich text to the documented tag allowlist.
- Attendance supports location/radius display, native selfie capture, the
  legacy image stamp and QR, attendance history, and authorized photo viewing.
  Worker-local attendance currently reports selfie storage as unsupported;
  this UI skips photo uploads when the Worker says they were not queued.
- Employee Directory supports the legacy employee list, today-shift status,
  search/filter/sort/pagination, and the employee detail dialog. The Worker
  `listEmployees` read RPC preserves the legacy row shape and includes inactive
  employees. Employee create/edit/deactivate and bulk import are not ported yet.
- Shift Roster shows the 26–25 period grid for every role and supports Admin/
  Manager single-cell draft edits. The Worker keeps the legacy zero-based month
  argument. Import and publish are not ported; publish remains gated on the
  roster snapshot policy decision.
- Requests shows request history with type filters, search, pagination, and a
  detail dialog. Worker `listRequests` enforces Employee ownership; both
  `listRequests` and `pendingApprovals` return only a boolean attachment marker,
  never a Drive ID or file data. Employee request history includes the current
  leave balance from `getLeaveBalances`; missing balances use the documented
  legacy default as a read-only projection. Request creation, approval actions, and
  attachment viewing are not ported yet.
- Approval Center shows the Admin/Manager pending queue using
  `pendingApprovals`; approval/rejection actions are not ported yet.
- Payroll shows legacy payroll history to Administrator/Payroll roles and the
  signed-in user's own payslip rows to every role. Reads preserve the legacy
  RPC row shapes, and the local D1 import now keeps the historical importer
  display label. Import, publish, PDF preview/download, export, and payroll
  correction workflows are not ported; the payslip PDF policy is still open.
- Reports is visible to Administrator, Manager, and Payroll roles. It opens the
  six legacy report dialogs through the compatibility `reportData` RPC:
  attendance, leave, overtime, payroll, employee summary, and late report.
  Excel export is still pending.
- Attendance Analytics is visible to Administrator and Manager roles. It reads
  the calendar-month `attendanceAnalytics` RPC and shows weekly, department,
  and employee aggregates. Excel export is still pending.
- Audit Log is visible to Administrator only. It preserves the legacy list and
  detail fields while exposing no raw audit metadata.
- Administration is visible to Administrator only and reads the safe Users,
  Departments, Positions, and Shift Master projections. It intentionally has
  no user, settings, or shift mutation controls while the Worker contract and
  secret-handling policy are reviewed.
- Dashboard and Announcements share a responsive React shell with theme toggle,
  role display, hash navigation, mobile sidebar, and unread announcement badge.
- `rpcClient.call<T>(fn, args)` owns the legacy GAS token in a private closure.
  Worker calls use same-origin cookies and the CSRF cookie/header pair; no raw
  Worker session value enters React state.
- The existing manifest, icons, and service worker are carried into this build.
  The React service worker has its own cache version and reads only the VAPID
  public key during build.
- Other pages and business operations remain in the legacy frontend until they
  are ported domain by domain.

## Migration status

This is an isolated foundation, not a production replacement. The existing
role matrix exposes these routes: Dashboard, Announcements, Attendance,
Employee Directory, Shift Roster, Requests, Approval Center, Payroll,
Reports, Analytics, Administration, and Audit Log. React currently implements
login, a read-only Dashboard view, the Announcements read/mark-read flow,
Attendance, Employee Directory read/detail, Shift Roster view/cell edit,
Requests history/detail and the Admin/Manager pending approval queue, and
Payroll history plus personal payslip list reads, all six legacy `reportData`
report reads, the monthly attendance analytics read, and the Administrator-only
audit list/detail view, plus the Administration master-data read view. Worker
announcement list, unread count, and mark-read are implemented source-only;
authoring, settings, and file/profile operations remain on the legacy backend.
Attendance camera/GPS behavior and the UI still need role-by-role UAT. Employee
management mutations, bulk import, roster import/publish, request creation,
approval actions, and attachment viewing are not included. Payroll workflows
for import, publish, PDF, export, and correction are not included. The remaining
announcement authoring, administration mutations/settings, audit export, and
profile interactions still need porting.

The repository has a legacy dashboard reference image at `../../loginstate.png`,
but there is no complete baseline set covering pages, roles, themes, and screen
sizes. The local preview could not be inspected in this session because the
computer-use browser surface was unavailable. Do not treat the current slice as
visual or workflow parity.

Before implementing or accepting the affected data modules, record decisions
for these open policies in the migration docs:

- Retention and deletion rules for selfie photos, medical attachments, and
  audit records.
- GPS precision, validation, and retention.
- Whether a published roster is an immutable snapshot.
- Whether payslip PDFs are immutable artifacts or generated on demand.
- How payroll corrections work after a period is published.
- Which Drive files move, and how their manifest and exceptions are reviewed.
- Reverse geocoding remains required. The migration Worker adapter is Google
  Maps; its staging secret, quota, timeout, and fallback still need
  configuration. Production legacy routing remains unchanged during migration.
  The React Attendance page currently shows “Di luar area” without contacting
  Google Maps only when `VITE_API_BACKEND=worker`; the legacy production
  bridge remains on Nominatim until an approved cutover.

Pages/GAS remains the production path. No Cloudflare resource provisioning,
Google data extraction, production routing change, or deployment is part of
this React build.

## Local development

Install dependencies, then run `npm run dev`. The default backend is the
legacy compatibility path. To use a local Worker, set
`VITE_API_BACKEND=worker`; Vite then proxies `/api/*` to
`VITE_API_TARGET` (default `http://127.0.0.1:8787`). The Worker must be running
with synthetic local data.

Worker selection is accepted only for Vite modes `development`, `local`,
`test`, and `staging`. A `production` build always selects the legacy
compatibility path.

Run `npm run check` for strict TypeScript checking, unit tests, and a Vite
build. The build writes only to `apps/web/dist/`.

## Open migration decisions

The login shell continues to load the same Google Fonts stylesheet as the
current application for visual parity. Push delivery and the Google Maps
geocoding quota/secret remain environment configuration; do not provision or
enable a production provider while the migration gate is open.

## Proposed React Pages Preview deployment (not authorized)

The legacy frontend is built into the repository-root dist/ directory.
The React frontend is built into apps/web/dist/. These artifacts are not
interchangeable.

For a future separately approved React Preview deployment:

1. Verify the repository checkpoint and clean-checkout reproducibility.
2. Verify the staging build mode and VITE_API_BACKEND=worker.
   A production-mode build selects the legacy backend.
3. Build the React frontend and inspect the generated apps/web/dist/ artifact,
   including its backend selection, service worker, and asset fingerprints.
4. Verify Pages project feast-attendance, Preview branch test,
   FEAST_API_ENV=test, API_STAGING bound to feast-api-test, and the Worker's
   D1 binding to feast_api_test.
5. Verify that Pages Functions and middleware are discovered from the
   intended repository-root working directory and included in the upload.
   Verify routing, API forwarding, and the Preview rollback plan.
6. Request explicit owner approval for the exact build artifact, working
   directory, command, and target before deployment.

Candidate command from the repository root, for future validation only:

    npx wrangler pages deploy apps/web/dist --project-name feast-attendance --branch test

This candidate has not been validated by an actual React Pages deployment.
Do not execute it under the documentation remediation gate.

After a separately approved deployment, verify the Preview asset hashes,
health, auth readiness, routing, login, session handling, and synthetic UAT.
Production Pages main, GAS, Google Sheets, Google Drive, and production
resources must remain unchanged.
