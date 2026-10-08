-- =====================================================================
-- 0003_identity_auth_sessions.sql
-- Area: identity / auth / session
-- Source: docs/cloudflare-migration/02-data-model.md §4
-- Legacy sheet: Users (Username, FullName, PasswordHash, Salt, Role,
--               Department, EmployeeID, ProfilePhoto, Active)
--
-- The legacy Users sheet has NO surrogate key: Username is the natural key.
-- D1 adds a stable internal id and keeps username_normalized UNIQUE.
-- =====================================================================

-- ---------------------------------------------------------------------
-- users
-- ---------------------------------------------------------------------
CREATE TABLE users (
  id                  TEXT PRIMARY KEY,
  username_normalized TEXT NOT NULL,
  username_display    TEXT NOT NULL,
  full_name           TEXT NOT NULL,
  role                TEXT NOT NULL
                        CHECK (role IN ('Administrator', 'Manager', 'Payroll', 'Employee')),
  department_id       TEXT REFERENCES departments (id) ON DELETE SET NULL,
  employee_id         TEXT REFERENCES employees (id) ON DELETE SET NULL,
  profile_file_id     TEXT REFERENCES file_objects (id) ON DELETE SET NULL,
  is_active           INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  -- Incremented on every credential change; invalidates every issued
  -- session (replaces the legacy PropertiesService 'sessver_<username>').
  password_version    INTEGER NOT NULL DEFAULT 1,
  legacy_id           TEXT,
  legacy_row_ref      TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  UNIQUE (username_normalized)
);

CREATE UNIQUE INDEX ux_users_legacy_id
  ON users (legacy_id)
  WHERE legacy_id IS NOT NULL;

CREATE INDEX ix_users_role_active
  ON users (role, is_active);

CREATE INDEX ix_users_employee
  ON users (employee_id);

CREATE INDEX ix_users_department
  ON users (department_id);

-- ---------------------------------------------------------------------
-- auth_credentials
-- Password hash is separated from the profile row and must never be
-- returned by any API or written to any log.
-- Legacy hash_algorithm values seen in the sheet:
--   'legacy_sha256'  -> bare 64-hex single-round SHA-256
--   'sha256i1000'    -> 'sha256i$1000$<hash>' iterated salted SHA-256
--   'argon2id'       -> target algorithm after transparent rehash
-- ---------------------------------------------------------------------
CREATE TABLE auth_credentials (
  user_id            TEXT PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  hash_algorithm     TEXT NOT NULL
                        CHECK (hash_algorithm IN (
                          'legacy_sha256',
                          'sha256i1000',
                          'pbkdf2_sha256',
                          'argon2id',
                          'scrypt'
                        )),
  password_hash      TEXT NOT NULL,
  -- Salt or KDF parameters, JSON-encoded. Never serialized to API/logs.
  salt_or_params     TEXT,
  -- NULL until the first successful login rehashes the legacy hash.
  migrated_at        TEXT,
  changed_at         TEXT NOT NULL,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);

-- ---------------------------------------------------------------------
-- sessions
-- id stores a hash of the cookie value, not the raw secret, so a D1 dump
-- never yields a live session.
-- ---------------------------------------------------------------------
CREATE TABLE sessions (
  id                          TEXT PRIMARY KEY,
  user_id                     TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  -- Snapshot of users.password_version at issue time.
  password_version_at_issue   INTEGER NOT NULL,
  issued_at                   TEXT NOT NULL,
  expires_at                  TEXT NOT NULL,
  last_seen_at                TEXT,
  revoked_at                  TEXT,
  revoked_reason              TEXT,
  -- Coarse client hint only. Never a full IP, never user agent strings
  -- that could carry device fingerprints.
  client_bucket               TEXT
);

CREATE INDEX ix_sessions_user
  ON sessions (user_id, revoked_at, expires_at);

-- Expired-session cleanup cron.
CREATE INDEX ix_sessions_expires
  ON sessions (expires_at);

CREATE INDEX ix_sessions_active
  ON sessions (user_id, expires_at)
  WHERE revoked_at IS NULL;
