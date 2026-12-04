// Shared by the member cloud API (cloud.ts) and the public share doors (share.ts).

export const CLOUD_DEFAULT_QUOTA_BYTES = 100 * 1024 * 1024;
export const CLOUD_MAX_FILE_BYTES = 30 * 1024 * 1024;
export const CLOUD_GRACE_SECONDS = 30 * 24 * 60 * 60;
export const CLOUD_NOTICE_7D_SECONDS = 7 * 24 * 60 * 60;
export const CLOUD_NOTICE_1D_SECONDS = 24 * 60 * 60;
export const SHARE_MAX_ITEMS = 50;
export const SHARE_SLUG_BYTES = 16; // 128 bit
export const SHARE_SECRET_BYTES = 12; // 96 bit
export const SHARE_COOKIE_TTL_SECONDS = 60 * 60;
export const SHARE_FAIL_WINDOW_SECONDS = 10 * 60;
export const SHARE_FAIL_LIMIT = 10;
export const SHARE_LOCK_SECONDS = 15 * 60;
/** Signed download links handed out by a ?key= manifest or MCP live this long. */
export const SHARE_DOWNLOAD_TOKEN_SECONDS = 10 * 60;
/** A cron purge claim older than this is treated as abandoned and may be taken again. */
export const PURGE_CLAIM_STALE_SECONDS = 30 * 60;
/** Revision 19: a lapsed account's objects sit in trash/ this long before the second stage deletes them. */
export const CLOUD_TRASH_HOLD_SECONDS = 7 * 24 * 60 * 60;
/**
 * Revision 19: cleanup of lapsed accounts deletes nothing unless
 * CLOUD_PURGE_ENABLED is "1" or "true". Unset (the default) means off.
 */
export function cloudPurgeEnabled(env: { CLOUD_PURGE_ENABLED?: string }): boolean {
  const value = (env.CLOUD_PURGE_ENABLED ?? "").trim().toLowerCase();
  return value === "1" || value === "true";
}
/**
 * Pending uploads older than this are reclaimed by the cron. Far longer than
 * any upload request can run, so the reclaim never races an upload whose
 * bytes have not landed yet.
 */
export const PENDING_UPLOAD_TTL_SECONDS = 24 * 60 * 60;
export const DEFAULT_PUBLIC_API_ORIGIN = "https://api.scroll.mymomentsmaker.com";

export const SHARE_SLUG_PATTERN = /^[a-z2-7]{26}$/;

export type CloudContentType = "image/png" | "image/jpeg" | "application/pdf";

/** Membership as /me computes it: desktop (Paddle) or iOS (Apple, either environment). */
export type MembershipSnapshot = {
  email: string;
  active: boolean;
  /** Latest member_until across platforms, unix seconds. Null if the account was never a member. */
  endsAt: number | null;
};

export type MembershipLookup = (accountId: string) => Promise<MembershipSnapshot | null>;

/** Membership for many accounts in a fixed number of queries. Missing accounts map to null. */
export type MembershipBatchLookup = (db: D1Database, accountIds: string[]) => Promise<Map<string, MembershipSnapshot | null>>;

export type CloudState = "active" | "read_only" | "none";

export type CloudAccess = { state: CloudState; graceEndsAt: number | null };

export function cloudAccessFrom(membership: MembershipSnapshot | null, now: number): CloudAccess {
  if (!membership) return { state: "none", graceEndsAt: null };
  if (membership.active) return { state: "active", graceEndsAt: null };
  if (membership.endsAt === null) return { state: "none", graceEndsAt: null };
  const graceEndsAt = membership.endsAt + CLOUD_GRACE_SECONDS;
  return { state: graceEndsAt > now ? "read_only" : "none", graceEndsAt };
}

export type CloudItemRow = {
  id: string;
  account_id: string;
  title: string;
  bytes: number;
  sha256: string;
  crc32: number;
  content_type: CloudContentType;
  width: number | null;
  height: number | null;
  created_at: number;
  deleted_at: number | null;
};

export type SharePackageRow = {
  id: string;
  account_id: string;
  slug: string;
  secret_hash: string;
  title: string;
  include_summary: number;
  expires_at: number | null;
  revoked_at: number | null;
  created_at: number;
  last_access_at: number | null;
  access_count: number;
};

export function objectKey(accountId: string, itemId: string, variant: "original" | "thumb"): string {
  return `u/${accountId}/${itemId}/${variant}`;
}

export function accountPrefix(accountId: string): string {
  return `u/${accountId}/`;
}

/**
 * Where the first cleanup stage moves an object (revision 19). trashedAt is
 * cloud_items.trashed_at, so a later move of the same item never shares a key
 * with an older copy that a restore may still be removing.
 */
export function trashKey(accountId: string, itemId: string, trashedAt: number, variant: "original" | "thumb"): string {
  return `trash/u/${accountId}/${itemId}/${trashedAt}/${variant}`;
}

export function trashPrefix(accountId: string): string {
  return `trash/u/${accountId}/`;
}

/**
 * Copies one R2 object (get, then put of its body with the same metadata).
 * False when the source is absent. Throws when R2 fails or the stored size
 * differs from the source.
 */
export async function copyObject(bucket: R2Bucket, from: string, to: string): Promise<boolean> {
  const source = await bucket.get(from);
  if (!source) return false;
  const stored = await bucket.put(to, source.body, {
    httpMetadata: source.httpMetadata,
    customMetadata: source.customMetadata,
  });
  if (!stored || stored.size !== source.size) throw new Error(`copy of ${from} stored ${stored?.size} of ${source.size} bytes`);
  return true;
}

/** Largest |seconds| a JavaScript Date can hold. */
const MAX_DATE_SECONDS = 8.64e12;

function usableSeconds(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= MAX_DATE_SECONDS;
}

export function isoOrNull(seconds: number | null | undefined): string | null {
  // A bad value in a row (text, NaN, out of range) must not turn a whole list into a 500.
  return usableSeconds(seconds) ? new Date(seconds * 1000).toISOString() : null;
}

/** True when a share's expiry has passed, or when the stored value is not a usable number. */
export function shareExpired(expiresAt: unknown, now: number): boolean {
  if (expiresAt === null || expiresAt === undefined) return false;
  if (!usableSeconds(expiresAt)) return true;
  return expiresAt <= now;
}

const EXTENSIONS: Record<CloudContentType, string[]> = {
  "image/png": [".png"],
  "image/jpeg": [".jpg", ".jpeg"],
  "application/pdf": [".pdf"],
};

export function downloadName(title: string, contentType: CloudContentType): string {
  const base = title.trim() || "file";
  const lower = base.toLowerCase();
  return EXTENSIONS[contentType].some((ext) => lower.endsWith(ext)) ? base : `${base}${EXTENSIONS[contentType][0]}`;
}

export function contentDisposition(kind: "attachment" | "inline", filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

export function isImage(contentType: string): boolean {
  return contentType === "image/png" || contentType === "image/jpeg";
}

export function cleanTitle(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
  return cleaned || fallback;
}

/** Live items of a share, in share order. Deleted items drop out silently. */
export async function liveShareItems(db: D1Database, packageId: string): Promise<CloudItemRow[]> {
  const rows = await db.prepare(
    `SELECT c.id, c.account_id, c.title, c.bytes, c.sha256, c.crc32, c.content_type, c.width, c.height, c.created_at, c.deleted_at
       FROM share_items si JOIN cloud_items c ON c.id = si.item_id
      WHERE si.package_id = ? AND c.deleted_at IS NULL AND ${notPurgingSql("c.account_id")}
      ORDER BY si.sort`,
  ).bind(packageId).all<CloudItemRow>();
  return rows.results;
}

export function shareUrls(apiOrigin: string, slug: string): { url: string; manifestUrl: string; mcpUrl: string } {
  return {
    url: `${apiOrigin}/s/${slug}`,
    manifestUrl: `${apiOrigin}/s/${slug}/manifest.json`,
    mcpUrl: `${apiOrigin}/mcp`,
  };
}

export function publicApiOrigin(env: Env): string {
  return (env.PUBLIC_API_ORIGIN || DEFAULT_PUBLIC_API_ORIGIN).replace(/\/+$/, "");
}

/** Shows a 20-character key as five groups of four for people. Both forms are accepted. */
export function groupKey(key: string): string {
  return key.match(/.{1,4}/g)?.join("-") ?? key;
}

/** Lowercases, drops spaces and hyphens, and folds digits that look like base32 letters. */
export function normalizeShareKey(value: string): string {
  return value.trim().toLowerCase().replace(/[\s-]/g, "").replace(/0/g, "o").replace(/1/g, "l").replace(/8/g, "b");
}

/**
 * D1 statements that remove every cloud and share row of an account. R2 objects are removed separately.
 * pending_uploads stay: an upload may still be in flight, and the cron drops each row only after its object is gone.
 */
export function cloudRowDeletes(db: D1Database, accountId: string): D1PreparedStatement[] {
  return [
    db.prepare("DELETE FROM share_items WHERE package_id IN (SELECT id FROM share_packages WHERE account_id = ?)").bind(accountId),
    db.prepare("DELETE FROM share_items WHERE item_id IN (SELECT id FROM cloud_items WHERE account_id = ?)").bind(accountId),
    db.prepare("DELETE FROM share_locks WHERE slug IN (SELECT slug FROM share_packages WHERE account_id = ?)").bind(accountId),
    db.prepare("DELETE FROM share_packages WHERE account_id = ?").bind(accountId),
    db.prepare("DELETE FROM cloud_items WHERE account_id = ?").bind(accountId),
    db.prepare("DELETE FROM cloud_accounts WHERE account_id = ?").bind(accountId),
  ];
}

/**
 * SQL that is true unless a purge of the given account has started. Once the
 * purge has started its objects may already be gone from R2, so every read
 * (cloud list, download, export, shares) treats the account's items and
 * shares as absent until the purge has finished. column is the SQL expression
 * holding the account id.
 */
export function notPurgingSql(column: string): string {
  return `NOT EXISTS (SELECT 1 FROM cloud_accounts WHERE account_id = ${column} AND purge_started_at IS NOT NULL)`;
}

/**
 * SQL that is true while cloud writes for account ?1 must be refused:
 * account deletion has started, a fresh cron purge claim holds it, or a purge
 * has started deleting objects (nothing new may be booked until it ends or a membership write aborts it).
 * ?2 is the oldest purge_claimed_at that still counts (now - 30 minutes).
 */
export const CLOUD_FROZEN_SQL = `EXISTS (SELECT 1 FROM cloud_accounts
   WHERE account_id = ?1 AND (deleting_at IS NOT NULL OR purge_claimed_at > ?2 OR purge_started_at IS NOT NULL))`;

export async function cloudWritesFrozen(db: D1Database, accountId: string, now: number): Promise<boolean> {
  const row = await db.prepare(`SELECT ${CLOUD_FROZEN_SQL} AS frozen`)
    .bind(accountId, now - PURGE_CLAIM_STALE_SECONDS).first<{ frozen: number }>();
  return Number(row?.frozen ?? 0) === 1;
}

/**
 * A membership write (revision 18): stop any cron cleanup of this account. The
 * claim and the start are both cleared; a purge that had started is marked
 * aborted (purge_aborted_at). The cron checks the marks before every R2
 * delete and stops once they are gone; its next run decides again from
 * cloud_retain_until. Meant to go into the same D1 batch as the write.
 */
export function abortPurgeStatement(db: D1Database, accountId: string, now: number): D1PreparedStatement {
  return db.prepare(`UPDATE cloud_accounts
      SET purge_aborted_at = CASE WHEN purge_started_at IS NOT NULL THEN ?2 ELSE purge_aborted_at END,
          purge_claimed_at = NULL, purge_started_at = NULL, updated_at = ?2
    WHERE account_id = ?1 AND (purge_claimed_at IS NOT NULL OR purge_started_at IS NOT NULL)`)
    .bind(accountId, now);
}

/** True once DELETE /account has started for this account. */
export async function accountDeleting(db: D1Database, accountId: string): Promise<boolean> {
  const row = await db.prepare("SELECT 1 AS deleting FROM cloud_accounts WHERE account_id = ? AND deleting_at IS NOT NULL")
    .bind(accountId).first();
  return Boolean(row);
}

/** Deletes the given R2 keys, 1000 per call. */
export async function deleteObjects(bucket: R2Bucket, keys: string[]): Promise<void> {
  for (let offset = 0; offset < keys.length; offset += 1000) {
    await bucket.delete(keys.slice(offset, offset + 1000));
  }
}

/** Deletes every R2 object under u/<account_id>/ and trash/u/<account_id>/. */
export async function purgeAccountObjects(bucket: R2Bucket, accountId: string): Promise<number> {
  let removed = 0;
  for (const prefix of [accountPrefix(accountId), trashPrefix(accountId)]) {
    let cursor: string | undefined;
    do {
      const page = await bucket.list({ prefix, cursor, limit: 1000 });
      const keys = page.objects.map((object) => object.key);
      if (keys.length > 0) {
        await bucket.delete(keys);
        removed += keys.length;
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
  }
  return removed;
}

/** True when no R2 object is left under u/<account_id>/ or trash/u/<account_id>/. */
export async function accountPrefixEmpty(bucket: R2Bucket, accountId: string): Promise<boolean> {
  for (const prefix of [accountPrefix(accountId), trashPrefix(accountId)]) {
    const page = await bucket.list({ prefix, limit: 1 });
    if (page.objects.length > 0) return false;
  }
  return true;
}

/** Every R2 key under u/<account_id>/. */
export async function accountObjectKeys(bucket: R2Bucket, accountId: string): Promise<Set<string>> {
  const keys = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix: accountPrefix(accountId), cursor, limit: 1000 });
    for (const object of page.objects) keys.add(object.key);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return keys;
}

export function chunks<T>(values: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let offset = 0; offset < values.length; offset += size) out.push(values.slice(offset, offset + size));
  return out;
}
