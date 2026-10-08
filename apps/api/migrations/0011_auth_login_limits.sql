-- =====================================================================
-- 0011_auth_login_limits.sql
-- Area: auth rate limiting
--
-- This table is authoritative for Worker login throttling. KV/cache and
-- isolate-local memory are deliberately not used for an authorization guard.
-- Keys contain only a normalized username or a one-way coarse client bucket;
-- raw IP addresses are never persisted.
-- =====================================================================

CREATE TABLE auth_login_limits (
  rate_key          TEXT PRIMARY KEY,
  window_started_at TEXT NOT NULL,
  attempt_count     INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  updated_at        TEXT NOT NULL
);

CREATE INDEX ix_auth_login_limits_updated
  ON auth_login_limits (updated_at);
