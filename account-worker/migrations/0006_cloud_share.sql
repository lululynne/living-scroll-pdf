-- Member cloud space and private share links.
-- Objects live in R2 (binding SCROLL_CLOUD) under u/<account_id>/<item_id>/<original|thumb>.
-- This migration only adds tables. Existing tables and columns are not touched.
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
  updated_at INTEGER NOT NULL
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

-- Wrong share keys, counted per slug and hashed IP. Ten inside ten minutes
-- locks that slug for that IP only, for fifteen minutes.
CREATE TABLE IF NOT EXISTS share_key_failures (
  slug TEXT NOT NULL,
  ip_hash TEXT NOT NULL,
  failed_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS share_key_failures_slug_ip ON share_key_failures(slug, ip_hash, failed_at);

CREATE TABLE IF NOT EXISTS share_locks (
  slug TEXT NOT NULL,
  ip_hash TEXT NOT NULL,
  locked_until INTEGER NOT NULL,
  PRIMARY KEY (slug, ip_hash)
);
