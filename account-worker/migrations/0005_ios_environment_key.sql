-- Apple membership is keyed by environment so Sandbox and Production can both
-- exist for one account. /me projects only one of them.
-- df039bc was never applied with wrangler d1 migrations apply --remote and that
-- worker was never deployed. 0004 therefore has no remote rows whose event_at
-- was advanced by DID_CHANGE_RENEWAL_STATUS. This migration does not backfill
-- event_at. It only rebuilds the primary key.
-- Order is 0003, then 0004, then this file. That order succeeds on a fresh
-- database and on a database that already applied 0003 and 0004. Desktop rows
-- keep source, plan, member_until, will_renew, event_at, and event_id.
-- accounts.plan and accounts.member_until are not updated here. Desktop
-- environment is stored as an empty string because PRIMARY KEY needs a real
-- value. That empty value is not an Apple environment and is not returned by
-- /me. iOS rows with a missing environment were visible on every /me before
-- this split, so they move to Production. Xcode is folded into Sandbox.

CREATE TABLE entitlements_env (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  platform TEXT NOT NULL CHECK (platform IN ('desktop', 'ios')),
  environment TEXT NOT NULL DEFAULT '',
  source TEXT CHECK (source IS NULL OR source IN ('paddle', 'apple')),
  plan TEXT NOT NULL DEFAULT 'free' CHECK (plan IN ('free', 'member')),
  member_until TEXT,
  will_renew INTEGER,
  original_transaction_id TEXT,
  event_at INTEGER,
  event_id TEXT,
  renewal_event_at INTEGER,
  renewal_event_id TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, platform, environment)
);

INSERT INTO entitlements_env (
  account_id, platform, environment, source, plan, member_until, will_renew,
  original_transaction_id, event_at, event_id, renewal_event_at, renewal_event_id, updated_at
)
SELECT
  account_id,
  platform,
  CASE
    WHEN platform = 'desktop' THEN ''
    WHEN environment IN ('Sandbox', 'Xcode') THEN 'Sandbox'
    ELSE 'Production'
  END,
  source,
  plan,
  member_until,
  will_renew,
  original_transaction_id,
  event_at,
  event_id,
  renewal_event_at,
  renewal_event_id,
  updated_at
FROM entitlements;

DROP TABLE entitlements;

ALTER TABLE entitlements_env RENAME TO entitlements;

CREATE UNIQUE INDEX IF NOT EXISTS entitlements_ios_original
  ON entitlements(original_transaction_id)
  WHERE original_transaction_id IS NOT NULL;
