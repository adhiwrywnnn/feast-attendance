# Data Migration Tool

Tool ini adalah alat transisi read-only untuk export CSV/JSON yang disediakan
operator. Tool tidak memiliki Google credential, tidak memanggil Google API,
tidak mengakses Cloudflare, tidak upload ke R2, dan tidak menghapus Drive file.

Source of truth tetap Google sampai cutover yang disetujui. Semua file target
dibuat sebagai metadata D1 `pending_upload` saja.

## Input

Jalankan dari repository root. Nama file yang dikenali ada di
`src/cli.mjs`, termasuk:

```text
Users Employees Departments Positions ShiftMaster Roster RosterMeta
RosterArchive Attendance Requests LeaveBalance PayrollHistory Payslips
AuditLog Settings PushSubscriptions Announcements AnnouncementReads
```

Setiap sheet dapat berupa JSON array/wrapper atau RFC 4180 CSV. Untuk mapping
Drive, tambahkan file optional `drive-inventory.json`:

```json
[
  {
    "legacy_drive_id": "DRIVE-ID-FROM-EXPORT",
    "content_type": "image/jpeg",
    "byte_size": 12345,
    "checksum_sha256": "64-hex-character-sha256",
    "original_name": "safe-display-name.jpg"
  }
]
```

Ukuran/checksum yang tidak tersedia tidak membuat file hilang. Row tetap masuk
manifest dan exception register, dengan state `pending_upload`.

## Commands

```powershell
node ops/data-migration/src/cli.mjs validate --input packages/test-fixtures/google-export --bucket feast-files-local
node ops/data-migration/src/cli.mjs transform --input packages/test-fixtures/google-export --out $env:TEMP\feast-transform.json
node ops/data-migration/src/cli.mjs manifest --input packages/test-fixtures/google-export --out $env:TEMP\feast-manifest --bucket feast-files-local
node ops/data-migration/src/cli.mjs import --input packages/test-fixtures/google-export --db $env:TEMP\feast.sqlite --out $env:TEMP\feast-import --bucket feast-files-local
node ops/data-migration/src/cli.mjs reconcile --input packages/test-fixtures/google-export --db $env:TEMP\feast.sqlite --out $env:TEMP\feast-reconcile --bucket feast-files-local
node ops/data-migration/src/cli.mjs all --input packages/test-fixtures/google-export --db $env:TEMP\feast-all.sqlite --out $env:TEMP\feast-all --bucket feast-files-local
```

The `all` command is intended for a disposable local database and recreates its
`--db` file. The `import` command reuses an existing local database and skips a
previously successful `(source_digest, kind, environment)` snapshot. Use
`--fresh` only for a disposable local database.

Exit codes:

- `0`: command completed and reconciliation verdict is `PASS` where applicable;
- `1`: input/database/tool error;
- `2`: reconciliation completed with `error`/`blocker` or failed checks;
- `64`: invalid command-line usage.

## Safety invariants

- No network or external service calls.
- No secret values are imported into `app_settings`.
- No password/token/GPS/medical/payload value is written to technical output.
- No blob/base64 column is created in D1.
- Invalid source data is registered, never silently dropped.
- Import is transactional and idempotent.
- Roster grid is normalized to one employee/date row.
- Payroll amounts use integer cents.
- Manifest keys never use full name, phone, username, or other sensitive text.

## Outputs

`manifest` and `all` write `file-manifest.json` and `.csv`. `reconcile` and
`all` write:

```text
reconciliation-report.json
reconciliation-report.md
exceptions.json
exceptions.csv
```

`all` also writes `run-summary.json`. Review the exception register before any
future staging import. A clean fixture may contain informational/warning
entries; `error` or `blocker` is a failed gate.

## Fixtures

`packages/test-fixtures/google-export` is synthetic and safe for local tests.
`packages/test-fixtures/anomaly-export` is expected to fail reconciliation and
is used to prove the gate catches bad source data.

Real Google exports, Drive inventories, database files, and reports must remain
outside Git and outside shared logs.
