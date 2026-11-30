-- Sandbox stays accepted on the live worker: App Review buys Sandbox against
-- production. environment is stored for lookup and is not returned by /me.
-- renewal_event_* is a separate sequence so DID_CHANGE_RENEWAL_STATUS cannot
-- advance the membership high-water in event_at.

ALTER TABLE entitlements ADD COLUMN environment TEXT;
ALTER TABLE entitlements ADD COLUMN renewal_event_at INTEGER;
ALTER TABLE entitlements ADD COLUMN renewal_event_id TEXT;
