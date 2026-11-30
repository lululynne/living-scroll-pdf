-- Membership is stored per platform. accounts.plan and accounts.member_until stay
-- the desktop projection so already-shipped Mac clients keep reading those columns.
-- This migration copies the current desktop state and does not update accounts.

ALTER TABLE accounts ADD COLUMN apple_account_token TEXT;

CREATE TABLE IF NOT EXISTS entitlements (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  platform TEXT NOT NULL CHECK (platform IN ('desktop', 'ios')),
  source TEXT CHECK (source IS NULL OR source IN ('paddle', 'apple')),
  plan TEXT NOT NULL DEFAULT 'free' CHECK (plan IN ('free', 'member')),
  member_until TEXT,
  will_renew INTEGER,
  original_transaction_id TEXT,
  event_at INTEGER,
  event_id TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, platform)
);

CREATE UNIQUE INDEX IF NOT EXISTS entitlements_ios_original
  ON entitlements(original_transaction_id)
  WHERE original_transaction_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS deleted_apple_transactions (
  original_transaction_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  email TEXT NOT NULL,
  deleted_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS apple_notifications (
  notification_uuid TEXT PRIMARY KEY,
  notification_type TEXT NOT NULL,
  signed_date INTEGER NOT NULL,
  received_at INTEGER NOT NULL
);

INSERT INTO entitlements (
  account_id, platform, source, plan, member_until, will_renew,
  original_transaction_id, event_at, event_id, updated_at
)
SELECT
  id,
  'desktop',
  CASE
    WHEN plan = 'member' OR member_until IS NOT NULL OR membership_event_at IS NOT NULL THEN 'paddle'
    ELSE NULL
  END,
  plan,
  member_until,
  NULL,
  NULL,
  membership_event_at,
  membership_event_id,
  updated_at
FROM accounts;
