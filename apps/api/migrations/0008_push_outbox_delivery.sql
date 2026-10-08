-- =====================================================================
-- 0008_push_outbox_delivery.sql
-- Area: push / outbox / delivery
-- Source: docs/cloudflare-migration/02-data-model.md §9
-- Legacy sheet: PushSubscriptions
--   (EmployeeID, Username, Endpoint, KeysP256dh, KeysAuth, CreatedAt, LastUsedAt)
-- Legacy has no outbox at all: notify_() swallows every failure and the
-- Pages send-push function does one sequential fetch per subscription.
-- =====================================================================

-- ---------------------------------------------------------------------
-- push_subscriptions
-- Endpoint is the identity key in the legacy system (savePushSubscription
-- upserts on Endpoint, removePushSubByEndpoint_ stops at the first match).
-- A SHA-256 of the endpoint is stored so uniqueness can be enforced without
-- indexing a multi-hundred-character column.
-- ---------------------------------------------------------------------
CREATE TABLE push_subscriptions (
  id                TEXT PRIMARY KEY,
  employee_id       TEXT REFERENCES employees (id) ON DELETE CASCADE,
  username         TEXT,
  -- Sensitive: device identifier. Never logged, never in audit metadata.
  endpoint          TEXT NOT NULL,
  endpoint_hash     TEXT NOT NULL,
  keys_p256dh       TEXT NOT NULL,
  keys_auth         TEXT NOT NULL,
  user_agent_bucket TEXT,
  is_active         INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at        TEXT NOT NULL,
  last_used_at      TEXT,
  expired_at        TEXT,
  updated_at        TEXT NOT NULL,
  UNIQUE (endpoint_hash)
);

CREATE INDEX ix_push_subscriptions_employee_active
  ON push_subscriptions (employee_id, is_active);

CREATE INDEX ix_push_subscriptions_username_active
  ON push_subscriptions (username, is_active);

CREATE INDEX ix_push_subscriptions_cleanup
  ON push_subscriptions (is_active, expired_at);

-- ---------------------------------------------------------------------
-- notification_outbox
-- Transactional outbox: written inside the business transaction that
-- publishes a payslip, approves a request or publishes an announcement.
-- event_key is UNIQUE so a retried business transaction enqueues once.
-- ---------------------------------------------------------------------
CREATE TABLE notification_outbox (
  id                TEXT PRIMARY KEY,
  -- Dedupe key for enqueueing, e.g.
  --   payslip:<payroll_run_id> | roster:<period_key>
  --   | req:<request_id> | ann:<announcement_id>
  event_key         TEXT NOT NULL,
  event_type        TEXT NOT NULL CHECK (event_type IN (
                      'payslip_published', 'roster_published',
                      'request_approved', 'request_rejected',
                      'announcement_published', 'checkin_reminder',
                      'checkout_reminder', 'test'
                    )),
  -- Audience resolved at enqueue time so a retry cannot widen the fan-out.
  audience_employee_ids_json TEXT NOT NULL,
  audience_usernames_json    TEXT,
  title             TEXT NOT NULL,
  body              TEXT NOT NULL,
  route             TEXT,
  icon              TEXT,
  -- Legacy client-side tag, reused as notification tag for replacement.
  tag               TEXT,
  status            TEXT NOT NULL DEFAULT 'pending' CHECK (status IN (
                      'pending', 'processing', 'sent', 'failed', 'dead_letter'
                    )),
  available_at      TEXT NOT NULL,
  attempt_count     INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  last_error        TEXT,
  source_migration_run_id TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  UNIQUE (event_key)
);

CREATE INDEX ix_notification_outbox_dispatch
  ON notification_outbox (status, available_at);

CREATE INDEX ix_notification_outbox_type_created
  ON notification_outbox (event_type, created_at);

-- ---------------------------------------------------------------------
-- notification_deliveries
-- One row per (outbox event, subscription) delivery attempt group.
-- dedupe_key is the Queue-retry guard: reprocessing the same message is a
-- no-op insert instead of a second notification.
-- ---------------------------------------------------------------------
CREATE TABLE notification_deliveries (
  id                    TEXT PRIMARY KEY,
  outbox_event_id       TEXT NOT NULL REFERENCES notification_outbox (id) ON DELETE CASCADE,
  subscription_id       TEXT REFERENCES push_subscriptions (id) ON DELETE SET NULL,
  dedupe_key            TEXT NOT NULL,
  -- sent | failed | expired_subscription | skipped_duplicate | dead_letter
  status                TEXT NOT NULL CHECK (status IN (
                          'sent', 'failed', 'expired_subscription',
                          'skipped_duplicate', 'dead_letter'
                        )),
  attempt_count         INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  -- 200 | 404 | 410 | 429 | 5xx. Response body is never stored.
  response_status       INTEGER,
  error_kind            TEXT,
  sent_at               TEXT,
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL,
  UNIQUE (dedupe_key)
);

CREATE INDEX ix_notification_deliveries_outbox
  ON notification_deliveries (outbox_event_id, status);

CREATE INDEX ix_notification_deliveries_status_created
  ON notification_deliveries (status, created_at);
