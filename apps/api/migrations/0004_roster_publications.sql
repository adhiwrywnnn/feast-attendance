-- =====================================================================
-- 0004_roster_publications.sql
-- Area: roster + publication
-- Source: docs/cloudflare-migration/02-data-model.md §5
-- Legacy sheets: Roster (WIDE grid: NAME | EMP ID | <date> | <date> | ...)
--                 RosterMeta (Period, PublishedBy, PublishedAt, Status)
--                 ROSTER_ARCHIVE (Date, EmployeeID, ShiftCode) — NOT in
--                 Config.gs, created at runtime by RosterService.gs.
--
-- The wide grid is never copied as-is: it is normalized into exactly one
-- row per employee per work_date by ops/data-migration.
-- =====================================================================

-- ---------------------------------------------------------------------
-- roster_publications
-- Legacy RosterMeta has no revision concept: publishPayroll-style upsert
-- overwrote a single row per period. revision is introduced here so a
-- re-publish cannot silently mutate an already-visible revision.
-- OPEN DECISION (Phase 0): whether immutable per-entry snapshots are
-- required. Until decided, roster_entries.published_revision marks which
-- revision covered the entry; see docs/cloudflare-migration/04.
-- ---------------------------------------------------------------------
CREATE TABLE roster_publications (
  id                  TEXT PRIMARY KEY,
  period_key          TEXT NOT NULL
                        CHECK (period_key GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]'),
  revision            INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  status              TEXT NOT NULL DEFAULT 'Draft'
                        CHECK (status IN ('Draft', 'Published', 'Archived')),
  published_at        TEXT,
  published_by_user_id TEXT REFERENCES users (id) ON DELETE SET NULL,
  -- Evidence of what was published: sha256 over the normalized entry set.
  snapshot_hash       TEXT,
  entry_count         INTEGER,
  legacy_row_ref      TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  UNIQUE (period_key, revision)
);

CREATE INDEX ix_roster_publications_period_status
  ON roster_publications (period_key, status);

-- ---------------------------------------------------------------------
-- roster_entries
-- THE critical constraint for the roster grid normalization.
-- ---------------------------------------------------------------------
CREATE TABLE roster_entries (
  id                  TEXT PRIMARY KEY,
  employee_id         TEXT NOT NULL REFERENCES employees (id) ON DELETE CASCADE,
  -- Business date in Asia/Makassar. For an overnight shift this is the
  -- SHIFT date, not the calendar date of the check-out.
  work_date           TEXT NOT NULL
                        CHECK (work_date GLOB '[0-9][0-9][0-9][0-9]-[0-2][0-9]-[0-3][0-9]'),
  -- Shift code. A NULL shift_id with a code present means the code is a
  -- valid off/day code (OFF, EXOFF, DC, AL, UPL, PH) that has no
  -- ShiftMaster row; legacy data contains such codes and they must not
  -- be silently discarded.
  shift_id            TEXT REFERENCES shifts (id) ON DELETE SET NULL,
  shift_code          TEXT NOT NULL,
  is_off_day          INTEGER NOT NULL DEFAULT 0 CHECK (is_off_day IN (0, 1)),
  -- manual | import | request | system
  source              TEXT NOT NULL DEFAULT 'import'
                        CHECK (source IN ('manual', 'import', 'request', 'system')),
  changed_by_user_id  TEXT REFERENCES users (id) ON DELETE SET NULL,
  published_revision  INTEGER,
  legacy_row_ref      TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,

  -- One record per employee per work date, no exceptions.
  UNIQUE (employee_id, work_date)
);

-- Daily shift view used by reminders and daily reports (docs 02 §11).
CREATE INDEX ix_roster_entries_date_shift
  ON roster_entries (work_date, shift_code);

-- Employee history / profile screen (docs 02 §5).
CREATE INDEX ix_roster_entries_employee_date
  ON roster_entries (employee_id, work_date DESC);

CREATE INDEX ix_roster_entries_published_revision
  ON roster_entries (published_revision, work_date);
