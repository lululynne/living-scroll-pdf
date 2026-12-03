-- Revision 2 of the cloud space: resumable account deletion, purge claims,
-- pending uploads, cron cursor, and an atomic wrong-key counter.
-- Only adds tables and columns, except share_key_failures, which held
-- short-lived wrong-key rows and is replaced by counters on share_locks.

-- deleting_at: DELETE /account has cancelled billing and started removing
-- cloud data. From then on every cloud write is refused. Cleared only by
-- the final batch that removes the account.
ALTER TABLE cloud_accounts ADD COLUMN deleting_at INTEGER;
-- purge_claimed_at: the cron has claimed this account for cleanup after the
-- grace period. Renewal paths set it back to NULL. Older than 30 minutes = stale.
ALTER TABLE cloud_accounts ADD COLUMN purge_claimed_at INTEGER;

-- An upload in flight. Written before the R2 put and removed in the same
-- batch that books the cloud_items row. The cron removes rows older than
-- one hour, and their R2 objects when no cloud_items row has that id.
-- No foreign key: a row must outlive a deleted account so its object is still found.
CREATE TABLE IF NOT EXISTS pending_uploads (
  item_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  object_key TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS pending_uploads_account ON pending_uploads(account_id);
CREATE INDEX IF NOT EXISTS pending_uploads_created ON pending_uploads(created_at);

-- Small key/value state for the cron (the account_id cursor).
CREATE TABLE IF NOT EXISTS cloud_maintenance_state (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Wrong keys per slug and hashed IP, counted in one UPSERT together with the lock.
-- locked_until 0 means not locked.
ALTER TABLE share_locks ADD COLUMN fail_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE share_locks ADD COLUMN window_started_at INTEGER NOT NULL DEFAULT 0;

DROP TABLE IF EXISTS share_key_failures;
