-- Member cloud space and private share links.
-- Objects live in R2 (binding SCROLL_CLOUD) under u/<account_id>/<item_id>/<original|thumb>.
-- This migration adds tables, two columns to subscriptions (attribution,
-- cancel_scheduled), two to checkout_tickets (subscription_id, ticket_id) and
-- the account_paddle_customers table, see the end of the file. deleted_paddle_subscriptions is left as it is, unused. Nothing is dropped. It holds the final structure of the cloud space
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
  deleted_at INTEGER,
  -- Revision 19: the first cleanup stage moved this item's objects to
  -- trash/u/<account_id>/<id>/<trashed_at>/. The second stage deletes them 7
  -- days later; a restore moves them back and sets this to NULL.
  trashed_at INTEGER
);

CREATE INDEX IF NOT EXISTS cloud_items_account ON cloud_items(account_id, deleted_at, created_at);
CREATE INDEX IF NOT EXISTS cloud_items_trashed ON cloud_items(account_id) WHERE trashed_at IS NOT NULL;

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
  -- Every membership write sets it back to NULL in its own batch.
  -- Older than 30 minutes = stale.
  purge_claimed_at INTEGER,
  -- Written under the claim right before the first R2 delete; cloud writes stay
  -- frozen while it is set. A membership write clears it too (revision 18): the
  -- cron checks before every R2 batch and stops.
  purge_started_at INTEGER,
  -- A membership write found a claim or a started purge and stopped it
  -- (revision 18). The next cron run decides again from cloud_retain_until.
  purge_aborted_at INTEGER,
  -- Revision 19: the cron is moving one batch to trash (copy, then delete the
  -- originals). A restore that sees it fresh (under 30 minutes) copies back
  -- but keeps the trash copies and trashed_at; the cron restores that batch
  -- itself if the purge was stopped meanwhile. Not cleared by membership writes.
  trash_moving_at INTEGER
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

-- Paddle subscriptions of this product that no account could take: no
-- account found, an account that is deleting or gone, or ownership in
-- conflict. The server never cancels a Paddle subscription: the webhook
-- answers 200 and a person checks each row, then refunds or binds it. A later event for the same
-- subscription that resolves to an account removes the row, except an open
-- hard_conflict, which only a person closes.
-- reason: why it waits (no_account, claimed_account_missing, account_deleting,
-- hard_conflict).
CREATE TABLE IF NOT EXISTS paddle_unattributed (
  subscription_id TEXT PRIMARY KEY,
  customer_id TEXT,
  email TEXT,
  price_id TEXT,
  status TEXT,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  event_id TEXT NOT NULL,
  reason TEXT,
  -- reason = 'hard_conflict' with resolved_at NULL: two proofs name different
  -- accounts. Until a person sets resolved_at, its customer id never opens the
  -- billing portal and the account holding its row cannot be deleted.
  resolved_at INTEGER
);

-- How the account of a Paddle subscription row was established.
-- hard: the subscription itself (its row), a redeemed checkout ticket bound to
-- this subscription, or an Apple transaction. inferred: only a customer id or
-- email match. Only a hard row's customer id opens the billing portal.
-- Rows that predate this column stay inferred: nothing recorded binds them to
-- a subscription id, so none is backfilled to hard. Apple rows are hard: an
-- Apple transaction proves its account.
ALTER TABLE subscriptions ADD COLUMN attribution TEXT NOT NULL DEFAULT 'inferred'
  CHECK (attribution IN ('hard', 'inferred'));

UPDATE subscriptions SET attribution = 'hard' WHERE source = 'apple';

-- 1 when the newest subscription event carried scheduled_change.action =
-- 'cancel' (canceled at period end, no renewal). Shown only: account deletion
-- asks Paddle itself whether a subscription still bills.
ALTER TABLE subscriptions ADD COLUMN cancel_scheduled INTEGER NOT NULL DEFAULT 0;

-- The subscription the first ticket-verified event bound this ticket to. From
-- then on the ticket is hard evidence for that subscription only. NULL: not
-- bound yet. Old tickets stay NULL (nothing ties them to a subscription).
ALTER TABLE checkout_tickets ADD COLUMN subscription_id TEXT;

-- The id the server puts into the checkout's Paddle custom_data (ticket_id).
-- A webhook finds its ticket only by this id. Not secret (the customer sees
-- custom_data); the redeem token stays the hashed ticket. NULL on older tickets.
ALTER TABLE checkout_tickets ADD COLUMN ticket_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS checkout_tickets_ticket_id ON checkout_tickets(ticket_id);

-- Every Paddle customer id a webhook has tied to an account. Rows are only
-- added (INSERT OR IGNORE); deleting the account only marks them. Account
-- deletion asks Paddle about each of them; the billing portal opens only for a
-- customer id listed under one account alone.
-- Rows outlive their account: deleting the account sets account_deleted_at
-- and keeps account_id and customer_id (nothing else, no email), so a
-- customer id once shared keeps every portal closed after one side leaves.
-- No foreign key, for the same reason.
CREATE TABLE IF NOT EXISTS account_paddle_customers (
  account_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL,
  account_deleted_at INTEGER,
  PRIMARY KEY (account_id, customer_id)
);
CREATE INDEX IF NOT EXISTS account_paddle_customers_customer ON account_paddle_customers(customer_id);

INSERT OR IGNORE INTO account_paddle_customers (account_id, customer_id, first_seen_at)
  SELECT id, paddle_customer_id, COALESCE(updated_at, 0) FROM accounts WHERE paddle_customer_id IS NOT NULL;
INSERT OR IGNORE INTO account_paddle_customers (account_id, customer_id, first_seen_at)
  SELECT s.account_id, s.paddle_customer_id, COALESCE(s.updated_at, 0)
    FROM subscriptions s JOIN accounts a ON a.id = s.account_id
   WHERE s.source = 'paddle' AND s.paddle_customer_id IS NOT NULL;

-- Cloud retention (revision 18). Unix seconds. Deleting cloud originals cannot
-- be undone, so cleanup reads these, not the membership shown to the customer:
-- the cron deletes only once cloud_retain_until + 30 days has passed.
-- cloud_retain_until only grows: every membership write (Paddle webhook, Apple
-- transaction or notification) merges its end in with MAX. The one exception is
-- an Apple refund or revocation (REFUND, REVOKE, a transaction with
-- revocationDate), which recomputes it from what is left.
-- cloud_retain_paddle_until is the Paddle side alone (also only grows), so an
-- Apple refund never drops a Paddle end that only an older account row held.
ALTER TABLE accounts ADD COLUMN cloud_retain_until INTEGER;
ALTER TABLE accounts ADD COLUMN cloud_retain_paddle_until INTEGER;

UPDATE accounts SET cloud_retain_paddle_until = (
  SELECT MAX(value) FROM (
    SELECT CAST(strftime('%s', accounts.member_until) AS INTEGER) AS value
    UNION ALL SELECT CAST(strftime('%s', e.member_until) AS INTEGER) FROM entitlements e
      WHERE e.account_id = accounts.id AND e.platform = 'desktop'
    UNION ALL SELECT CAST(strftime('%s', s.current_period_ends_at) AS INTEGER) FROM subscriptions s
      WHERE s.account_id = accounts.id AND s.source = 'paddle'
  ));
UPDATE accounts SET cloud_retain_until = (
  SELECT MAX(value) FROM (
    SELECT accounts.cloud_retain_paddle_until AS value
    UNION ALL SELECT CAST(strftime('%s', e.member_until) AS INTEGER) FROM entitlements e
      WHERE e.account_id = accounts.id AND e.platform = 'ios'
  ));
