-- =====================================================================
-- 0009_announcements_settings_audit.sql
-- Area: announcements / settings / audit
-- Source: docs/cloudflare-migration/02-data-model.md §9
-- Legacy sheets: Announcements, AnnouncementReads, Settings, AuditLog
-- =====================================================================

-- ---------------------------------------------------------------------
-- announcements
-- Legacy Status vocabulary: Draft | Published | Archived.
-- Body is already-sanitized rich HTML (allowlist
-- p,b,strong,i,em,u,a,ul,ol,li,br with javascript: stripped).
-- Audience is dual-shaped in the legacy sheet: literal 'ALL' or a JSON
-- array of department names. Stored as JSON so it becomes queryable.
-- ---------------------------------------------------------------------
CREATE TABLE announcements (
  id                TEXT PRIMARY KEY,
  title             TEXT NOT NULL,
  body_html         TEXT NOT NULL,
  author_user_id    TEXT REFERENCES users (id) ON DELETE SET NULL,
  author_name       TEXT,
  -- 'ALL' or a JSON array of department names.
  audience_json     TEXT NOT NULL DEFAULT '"ALL"',
  expires_on        TEXT
                      CHECK (expires_on IS NULL OR expires_on GLOB '[0-9][0-9][0-9][0-9]-[0-2][0-9]-[0-3][0-9]'),
  -- Draft | Published | Archived
  status            TEXT NOT NULL DEFAULT 'Draft' CHECK (status IN ('Draft', 'Published', 'Archived')),
  created_at        TEXT NOT NULL,
  published_at      TEXT,
  legacy_id         TEXT,
  legacy_row_ref    TEXT,
  updated_at        TEXT NOT NULL,
  version           INTEGER NOT NULL DEFAULT 1
);

CREATE UNIQUE INDEX ux_announcements_legacy_id
  ON announcements (legacy_id)
  WHERE legacy_id IS NOT NULL;

CREATE INDEX ix_announcements_status_published
  ON announcements (status, published_at DESC);

-- ---------------------------------------------------------------------
-- announcement_reads
-- markAnnouncementRead is a read-then-append in the legacy system, so
-- duplicates are expected. UNIQUE makes the write idempotent.
-- ---------------------------------------------------------------------
CREATE TABLE announcement_reads (
  id                TEXT PRIMARY KEY,
  announcement_id   TEXT NOT NULL REFERENCES announcements (id) ON DELETE CASCADE,
  employee_id       TEXT NOT NULL REFERENCES employees (id) ON DELETE CASCADE,
  read_at           TEXT NOT NULL,
  created_at        TEXT NOT NULL,
  UNIQUE (announcement_id, employee_id)
);

CREATE INDEX ix_announcement_reads_employee
  ON announcement_reads (employee_id, read_at DESC);

-- ---------------------------------------------------------------------
-- app_settings
-- Key/value business configuration only. Secrets must never be stored
-- here; they belong in Worker secrets.
-- The importer refuses rows whose key matches a secret-looking pattern
-- and routes them to the exception register instead.
-- ---------------------------------------------------------------------
CREATE TABLE app_settings (
  setting_key       TEXT PRIMARY KEY,
  -- Validated JSON or text.
  value_json        TEXT,
  value_text        TEXT,
  -- Monotonic revision so a settings change can be replayed safely.
  revision          INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  updated_by_user_id TEXT REFERENCES users (id) ON DELETE SET NULL,
  -- Legacy row reference, since duplicate Settings keys exist in the sheet.
  legacy_row_ref    TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

CREATE INDEX ix_app_settings_updated
  ON app_settings (updated_at DESC);

-- ---------------------------------------------------------------------
-- audit_events
-- Append-only business audit. Distinct from technical logs: this stores
-- who did what, to which target, when, with minimal safe context.
-- Passwords, hashes, medical content, tokens and precise GPS must never
-- appear here; audit_events.metadata_json is for a fixed safe key set.
-- ---------------------------------------------------------------------
CREATE TABLE audit_events (
  id                TEXT PRIMARY KEY,
  occurred_at       TEXT NOT NULL,
  actor_user_id     TEXT REFERENCES users (id) ON DELETE SET NULL,
  -- Preserved even when the actor row is later removed.
  actor_label       TEXT,
  actor_role        TEXT,
  action            TEXT NOT NULL,
  target_type       TEXT,
  target_id         TEXT,
  request_id        TEXT,
  -- Safe, bounded summary. Not a payload dump.
  summary           TEXT,
  metadata_json     TEXT,
  source_migration_run_id TEXT,
  created_at        TEXT NOT NULL,
  legacy_id         TEXT
);

CREATE UNIQUE INDEX ux_audit_events_legacy_id
  ON audit_events (legacy_id)
  WHERE legacy_id IS NOT NULL;

-- listAuditLog sorts every row today; the index bounds that in D1.
CREATE INDEX ix_audit_events_occurred
  ON audit_events (occurred_at DESC);

CREATE INDEX ix_audit_events_actor
  ON audit_events (actor_user_id, occurred_at DESC);

CREATE INDEX ix_audit_events_target
  ON audit_events (target_type, target_id);

CREATE INDEX ix_audit_events_action
  ON audit_events (action, occurred_at DESC);
