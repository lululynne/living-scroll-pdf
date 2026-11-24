ALTER TABLE accounts ADD COLUMN membership_event_id TEXT;
ALTER TABLE subscriptions ADD COLUMN event_id TEXT;
ALTER TABLE checkout_tickets ADD COLUMN redeemed_source TEXT;

CREATE TABLE IF NOT EXISTS deleted_paddle_subscriptions (
  subscription_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  email TEXT NOT NULL,
  deleted_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS deleted_paddle_subscriptions_email
  ON deleted_paddle_subscriptions(email);
