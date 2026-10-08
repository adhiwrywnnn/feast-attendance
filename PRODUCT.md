# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Feast staff and administrators use the system to record, review, and manage employee attendance. When maintenance mode is active, users need a clear status page; administrators need a documented bypass path.

## Product Purpose

Feast Attendance System manages GPS-based check-in and check-out, rosters, attendance history, requests, approvals, reports, payroll, and administration through a Cloudflare Pages frontend backed by Google Apps Script and Google Sheets.

## Operating Context

The product is used from a browser or installable PWA. The maintenance surface is shown while planned or active system work is underway and polls the backend until maintenance mode is disabled.

## Capabilities and Constraints

- The maintenance page must keep polling `isMaintenanceOn()` and reload automatically when maintenance ends.
- The administrator bypass remains available through `?bypass=1`.
- The page is a static HTML file served by Google Apps Script and must work on desktop and mobile.
- Product copy is Indonesian; technical identifiers and the bypass query parameter remain unchanged.

## Evidence on Hand

- Primary application: `https://feast-attendance.pages.dev`
- Maintenance implementation: `maintenance.html`
- Existing visual tokens: `css.html`
- Product handoff: `README.md`

## Product Principles

- Make attendance records dependable and auditable.
- Keep operational states clear before making them expressive.
- Preserve a practical path for administrators during incidents.
- Prefer calm, useful feedback over alarming system language.
