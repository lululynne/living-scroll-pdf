-- Member cloud space and private share links.
-- Objects live in R2 (binding SCROLL_CLOUD) under u/<account_id>/<item_id>/<original|thumb>.
-- This migration adds tables, one column to deleted_paddle_subscriptions
-- (cancel_confirmed_at) and one to subscriptions (attribution), see the end of the file. Nothing is dropped. It holds the final structure of the cloud space
-- (an earlier 0007 was folded in before any environment applied either file).
-- All *_at columns are unix seconds, like the rest of this schema.

CREATE TABLE IF NOT EXISTS cloud_items (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  -- CRC-32 of the original, computed during upload so zip export can write
  -- headers without reading each object twice.
  crc32 INTEGER NOT NULL,
  content_type TEXT NOT NULL CHECK (content_type IN ('image/png', 'image/jpeg', 'application/pdf')),
  width INTEGER,
  height INTEGER,
  created_at INTEGER NOT NULL,
  deleted_at INTEGER
);

CREATE INDEX IF NOT EXISTS cloud_items_account ON cloud_items(account_id, deleted_at, created_at);

-- Per-account cloud settings. quota_bytes NULL means the default (100 MiB).
-- notice_* hold the lapse reminder state for one grace period. When the grace
-- end changes (renewal, then a new lapse) the old marks no longer apply.
CREATE TABLE IF NOT EXISTS cloud_accounts (
  account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  quota_bytes INTEGER,
  notice_grace_ends_at INTEGER,
  notice_7d_at INTEGER,
  notice_1d_at INTEGER,
  updated_at INTEGER NOT NULL,
  -- DELETE /account has started. From then on every cloud write and every new
  -- purchase is refused. Cleared only by the final batch that removes the account.
  deleting_at INTEGER,
  -- The cron has claimed this account for cleanup after the grace period.
  -- Renewal paths set it back to NULL while purge_started_at is NULL.
  -- Older than 30 minutes = stale.
  purge_claimed_at INTEGER,
  -- Written under the claim right before the first R2 delete. From then on the
  -- purge runs to the end (renewal no longer stops it) and cloud writes stay frozen.
  purge_started_at INTEGER
);

CREATE TABLE IF NOT EXISTS share_packages (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  slug TEXT NOT NULL UNIQUE,
  secret_hash TEXT NOT NULL,
  title TEXT NOT NULL,
  include_summary INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL,
  last_access_at INTEGER,
  access_count INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS share_packages_account ON share_packages(account_id, created_at);

CREATE TABLE IF NOT EXISTS share_items (
  package_id TEXT NOT NULL REFERENCES share_packages(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL REFERENCES cloud_items(id) ON DELETE CASCADE,
  sort INTEGER NOT NULL,
  PRIMARY KEY (package_id, item_id)
);

CREATE INDEX IF NOT EXISTS share_items_item ON share_items(item_id);

-- An upload in flight. Written before the R2 put and removed in the same
-- batch that books the cloud_items row. Account deletion and cleanup leave
-- these rows alone: the cron removes a row only after its object is gone.
-- reclaim_started_at: the cron has taken the row; a booking that sees it set
-- is refused, so a reclaimed object is never booked.
-- version: raised each time an upload records its key again; the cron removes
-- a row only if the version it read is still current.
-- No foreign key: a row must outlive a deleted account so its object is still found.
CREATE TABLE IF NOT EXISTS pending_uploads (
  item_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  object_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  reclaim_started_at INTEGER,
  version INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS pending_uploads_account ON pending_uploads(account_id);
CREATE INDEX IF NOT EXISTS pending_uploads_created ON pending_uploads(created_at);

-- Small key/value state for the cron (the account_id cursor).
CREATE TABLE IF NOT EXISTS cloud_maintenance_state (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Wrong share keys per slug and hashed IP, counted in one UPSERT together with
-- the lock. Ten inside a fixed ten minute window lock that slug for that IP
-- only, for fifteen minutes. locked_until 0 means not locked.
CREATE TABLE IF NOT EXISTS share_locks (
  slug TEXT NOT NULL,
  ip_hash TEXT NOT NULL,
  locked_until INTEGER NOT NULL,
  fail_count INTEGER NOT NULL DEFAULT 0,
  window_started_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (slug, ip_hash)
);

-- When Paddle confirmed the cancel of a tombstoned subscription (the cancel call
-- succeeded, or Paddle reported it canceled). NULL means not confirmed yet: a
-- webhook for that subscription retries the cancel instead of skipping it.
-- Tombstones written before this column stay NULL: an older deletion could
-- tombstone a subscription without canceling it (a local period already over),
-- so the cron asks Paddle to cancel each one and confirms only on success.
ALTER TABLE deleted_paddle_subscriptions ADD COLUMN cancel_confirmed_at INTEGER;

-- Paddle subscriptions of this product that no account could be tied to by
-- hard evidence (a subscription row with hard attribution, a tombstone, a
-- redeemed ticket): customer id or email guesses, or custom_data alone.
-- Account deletion also moves its inferred subscription rows here.
-- They are never canceled automatically: the webhook answers 200 and a person
-- checks each row, then refunds or binds it. A later event for the same
-- subscription that resolves to an account removes the row.
-- reason: why it waits (no_account, deleting_account_guess, account_deleted,
-- account_missing, hard_conflict, ...).
CREATE TABLE IF NOT EXISTS paddle_unattributed (
  subscription_id TEXT PRIMARY KEY,
  customer_id TEXT,
  email TEXT,
  price_id TEXT,
  status TEXT,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  event_id TEXT NOT NULL,
  reason TEXT
);

-- How the account of a Paddle subscription row was established.
-- hard: the subscription itself (its row), a redeemed checkout ticket, or an
-- Apple transaction. inferred: only a customer id or email match.
-- Account deletion cancels only hard rows; inferred rows go to
-- paddle_unattributed for a person to check.
-- Rows that predate this column default to inferred: nothing recorded proves
-- them. The backfill below makes a row hard only when a redeemed checkout
-- ticket of the same account and price exists and the customer ids do not
-- contradict (row or account has none, or they match).
ALTER TABLE subscriptions ADD COLUMN attribution TEXT NOT NULL DEFAULT 'inferred'
  CHECK (attribution IN ('hard', 'inferred'));

UPDATE subscriptions SET attribution = 'hard'
 WHERE source = 'apple'
    OR (source = 'paddle' AND EXISTS (
         SELECT 1 FROM checkout_tickets t JOIN accounts a ON a.id = t.account_id
          WHERE t.account_id = subscriptions.account_id
            AND t.price_id = subscriptions.price_id
            AND t.used_at IS NOT NULL AND t.redeemed_source IS NOT NULL
            AND (subscriptions.paddle_customer_id IS NULL OR a.paddle_customer_id IS NULL
                 OR a.paddle_customer_id = subscriptions.paddle_customer_id)));
