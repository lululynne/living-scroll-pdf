// Member cloud space: upload, list, download, delete, usage, zip export,
// share package management, and the lapse maintenance run by the cron trigger.

import { base32, hashSecret, randomBytes } from "./crypto";
import {
  CLOUD_DEFAULT_QUOTA_BYTES,
  CLOUD_MAX_FILE_BYTES,
  CLOUD_NOTICE_1D_SECONDS,
  CLOUD_NOTICE_7D_SECONDS,
  CLOUD_FROZEN_SQL,
  PENDING_UPLOAD_TTL_SECONDS,
  PURGE_CLAIM_STALE_SECONDS,
  SHARE_FAIL_WINDOW_SECONDS,
  SHARE_MAX_ITEMS,
  SHARE_SECRET_BYTES,
  SHARE_SLUG_BYTES,
  accountObjectKeys,
  chunks,
  cloudAccessFrom,
  cloudWritesFrozen,
  contentDisposition,
  deleteObjects,
  downloadName,
  groupKey,
  isoOrNull,
  shareExpired,
  liveShareItems,
  notPurgingSql,
  objectKey,
  publicApiOrigin,
  shareUrls,
  type CloudAccess,
  type CloudContentType,
  type CloudItemRow,
  type MembershipBatchLookup,
  type MembershipLookup,
  type SharePackageRow,
  cleanTitle,
  abortPurgeStatement,
  CLOUD_GRACE_SECONDS,
  CLOUD_TRASH_HOLD_SECONDS,
  cloudPurgeEnabled,
  copyObject,
  trashKey,
} from "./cloud-common";
import { ZIP_MAX_BYTES, ZIP_MAX_ENTRIES, crc32Final, crc32Update, uniqueZipNames, zipStream } from "./zip";

const MISSING_FILES_NAME = "缺失文件.txt";

const HEAD_PROBE_BYTES = 256 * 1024;

const SHARE_TTLS: Record<string, number | null> = {
  "1d": 24 * 60 * 60,
  "7d": 7 * 24 * 60 * 60,
  "30d": 30 * 24 * 60 * 60,
  never: null,
};

export type CloudNotice = { accountId: string; email: string; stage: "7d" | "1d"; deleteAt: number };

/** Lapse reminders. P1 records the state and calls this; mail delivery is a later card. */
export interface CloudNotifier {
  notifyCloudExpiry(notice: CloudNotice): Promise<void>;
}

export class LogCloudNotifier implements CloudNotifier {
  async notifyCloudExpiry(notice: CloudNotice): Promise<void> {
    console.log(JSON.stringify({ kind: "cloud_expiry_notice", account_id: notice.accountId, stage: notice.stage, delete_at: notice.deleteAt }));
  }
}

export type CloudHost = {
  env: Env;
  now: number;
  pepper: string;
  corsHeaders: Record<string, string>;
  json: (body: unknown, status: number) => Response;
  session: (request: Request) => Promise<{ accountId: string } | Response>;
  membership: MembershipLookup;
};

type Usage = { used: number; count: number; quota: number };

export async function handleCloud(request: Request, url: URL, host: CloudHost): Promise<Response | null> {
  const path = url.pathname;
  const method = request.method;
  const itemMatch = /^\/cloud\/items\/([^/]+)(\/download)?$/.exec(path);
  const shareMatch = /^\/cloud\/shares\/([^/]+)$/.exec(path);
  const known =
    ((path === "/cloud/items") && (method === "GET" || method === "POST"))
    || (itemMatch && itemMatch[2] && method === "GET")
    || (itemMatch && !itemMatch[2] && method === "DELETE")
    || (path === "/cloud/usage" && method === "GET")
    || (path === "/cloud/export" && method === "GET")
    || (path === "/cloud/shares" && (method === "GET" || method === "POST"))
    || (shareMatch && method === "DELETE");
  if (!known) return null;

  const session = await host.session(request);
  if (session instanceof Response) return session;
  const accountId = session.accountId;
  const access = cloudAccessFrom(await host.membership(accountId), host.now);
  if (access.state === "none") return host.json({ error: "cloud_membership_required" }, 403);
  const bucket = host.env.SCROLL_CLOUD;
  if (!bucket) return host.json({ error: "cloud_unavailable" }, 503);

  if (path === "/cloud/items" && method === "POST") return uploadItem(request, url, host, bucket, accountId, access);
  if (path === "/cloud/items" && method === "GET") return listItems(host, accountId, access);
  if (path === "/cloud/usage") return host.json(await usagePayload(host.env.DB, accountId, access), 200);
  if (path === "/cloud/export") return exportAll(host, bucket, accountId);
  if (itemMatch && itemMatch[2]) return downloadItem(host, bucket, accountId, decodeURIComponent(itemMatch[1]));
  if (itemMatch) return deleteItem(host, bucket, accountId, access, decodeURIComponent(itemMatch[1]));
  if (path === "/cloud/shares" && method === "POST") return createShare(request, host, accountId, access);
  if (path === "/cloud/shares" && method === "GET") return listShares(host, accountId, access);
  if (shareMatch) return revokeShare(host, accountId, decodeURIComponent(shareMatch[1]));
  return null;
}

async function usageOf(db: D1Database, accountId: string): Promise<Usage> {
  const row = await db.prepare(
    `SELECT COALESCE(SUM(bytes), 0) AS used, COUNT(*) AS count,
            (SELECT quota_bytes FROM cloud_accounts WHERE account_id = ?1) AS quota
       FROM cloud_items WHERE account_id = ?1 AND deleted_at IS NULL AND ${notPurgingSql("?1")}`,
  ).bind(accountId).first<{ used: number; count: number; quota: number | null }>();
  return { used: Number(row?.used ?? 0), count: Number(row?.count ?? 0), quota: Number(row?.quota ?? CLOUD_DEFAULT_QUOTA_BYTES) };
}

async function usagePayload(db: D1Database, accountId: string, access: CloudAccess): Promise<Record<string, unknown>> {
  const usage = await usageOf(db, accountId);
  return {
    used_bytes: usage.used,
    quota_bytes: usage.quota,
    remaining_bytes: Math.max(0, usage.quota - usage.used),
    item_count: usage.count,
    max_file_bytes: CLOUD_MAX_FILE_BYTES,
    state: access.state,
    grace_ends_at: isoOrNull(access.graceEndsAt),
  };
}

function frozen(host: CloudHost): Response {
  return host.json({ error: "cloud_account_frozen" }, 409);
}

function quotaExceeded(host: CloudHost, usage: Usage, needed: number): Response {
  return host.json({ error: "cloud_quota_exceeded", used_bytes: usage.used, quota_bytes: usage.quota, needed_bytes: needed }, 413);
}

function itemPayload(row: CloudItemRow): Record<string, unknown> {
  return {
    id: row.id,
    title: row.title,
    bytes: row.bytes,
    sha256: row.sha256,
    content_type: row.content_type,
    width: row.width,
    height: row.height,
    created_at: isoOrNull(row.created_at),
  };
}

export function sniffContentType(head: Uint8Array): CloudContentType | null {
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (head.length >= 8 && png.every((byte, index) => head[index] === byte)) return "image/png";
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "image/jpeg";
  if (head.length >= 5 && head[0] === 0x25 && head[1] === 0x50 && head[2] === 0x44 && head[3] === 0x46 && head[4] === 0x2d) {
    return "application/pdf";
  }
  return null;
}

export function imageSize(type: CloudContentType, head: Uint8Array): { width: number | null; height: number | null } {
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  if (type === "image/png" && head.length >= 24) {
    return { width: view.getUint32(16), height: view.getUint32(20) };
  }
  if (type === "image/jpeg") {
    let offset = 2;
    while (offset + 9 < head.length) {
      if (head[offset] !== 0xff) { offset += 1; continue; }
      const marker = head[offset + 1];
      if (marker === 0xff) { offset += 1; continue; }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
      const length = view.getUint16(offset + 2);
      const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isFrame) return { height: view.getUint16(offset + 5), width: view.getUint16(offset + 7) };
      if (marker === 0xda || marker === 0xd9 || length < 2) break;
      offset += 2 + length;
    }
  }
  return { width: null, height: null };
}

function declaredLength(request: Request): number | null {
  const raw = request.headers.get("content-length");
  if (raw === null || !/^\d+$/.test(raw.trim())) return null;
  const value = Number(raw.trim());
  return Number.isSafeInteger(value) ? value : null;
}

function concat(chunks: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function hex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function uploadItem(
  request: Request,
  url: URL,
  host: CloudHost,
  bucket: R2Bucket,
  accountId: string,
  access: CloudAccess,
): Promise<Response> {
  if (access.state !== "active") return host.json({ error: "cloud_read_only", grace_ends_at: isoOrNull(access.graceEndsAt) }, 403);
  const length = declaredLength(request);
  if (length === null) return host.json({ error: "length_required" }, 411);
  if (length > CLOUD_MAX_FILE_BYTES) return host.json({ error: "cloud_file_too_large", max_bytes: CLOUD_MAX_FILE_BYTES }, 413);
  if (length === 0 || !request.body) return host.json({ error: "cloud_empty_file" }, 400);
  const db = host.env.DB;
  // Account deletion or a cron purge freezes every cloud write.
  if (await cloudWritesFrozen(db, accountId, host.now)) return frozen(host);
  const before = await usageOf(db, accountId);
  if (before.used + length > before.quota) return quotaExceeded(host, before, length);

  // Read just enough to check the magic number before anything is written.
  const reader = request.body.getReader();
  const headChunks: Uint8Array[] = [];
  let headBytes = 0;
  let ended = false;
  while (headBytes < 8) {
    const { done, value } = await reader.read();
    if (done) { ended = true; break; }
    if (value && value.byteLength > 0) { headChunks.push(value); headBytes += value.byteLength; }
  }
  const head = concat(headChunks, headBytes);
  const contentType = sniffContentType(head);
  if (!contentType) {
    if (!ended) { try { await reader.cancel(); } catch { /* discarded */ } }
    return host.json({ error: "cloud_unsupported_type", allowed: ["image/png", "image/jpeg", "application/pdf"] }, 415);
  }

  const itemId = crypto.randomUUID();
  const key = objectKey(accountId, itemId, "original");
  const staleClaim = host.now - PURGE_CLAIM_STALE_SECONDS;
  // Recorded before the R2 put, so an object whose booking never lands is still found by the cron.
  const pending = await db.prepare(
    `INSERT INTO pending_uploads (item_id, account_id, object_key, created_at)
     SELECT ?3, ?1, ?4, ?5 WHERE NOT ${CLOUD_FROZEN_SQL}`,
  ).bind(accountId, staleClaim, itemId, key, host.now).run();
  if ((pending.meta.changes ?? 0) !== 1) {
    if (!ended) { try { await reader.cancel(); } catch { /* discarded */ } }
    return frozen(host);
  }
  // After a failed delete the key is recorded again under a new version. A cron
  // reclaim that read the row (and found no object) before the bytes landed then
  // deletes nothing, so the row stays for a later reclaim.
  const recordKeyAgain = async (): Promise<void> => {
    try {
      await db.prepare(
        `INSERT INTO pending_uploads (item_id, account_id, object_key, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(item_id) DO UPDATE SET version = pending_uploads.version + 1, created_at = excluded.created_at`,
      ).bind(itemId, accountId, key, host.now).run();
    } catch { /* nothing left to record it with */ }
  };
  const dropUpload = async (): Promise<void> => {
    try { await bucket.delete(key); } catch { await recordKeyAgain(); return; }
    try { await db.prepare("DELETE FROM pending_uploads WHERE item_id = ?").bind(itemId).run(); } catch { /* reclaimed later */ }
  };
  // Workers exposes DigestStream on crypto; the WebWorker lib type does not list it.
  const Digest = (crypto as unknown as { DigestStream: typeof DigestStream }).DigestStream;
  const digest = new Digest("SHA-256");
  const digestWriter = digest.getWriter();
  let crc = 0xffffffff;
  let total = 0;
  const probe: Uint8Array[] = [];
  let probeBytes = 0;
  let pendingHead: Uint8Array | null = head;
  const source = new ReadableStream<Uint8Array>({
    async pull(controller) {
      let chunk: Uint8Array;
      if (pendingHead) {
        chunk = pendingHead;
        pendingHead = null;
      } else {
        const { done, value } = ended ? { done: true, value: undefined } : await reader.read();
        if (done) {
          await digestWriter.close();
          controller.close();
          return;
        }
        if (!value || value.byteLength === 0) return;
        chunk = value;
      }
      total += chunk.byteLength;
      if (total > length) {
        controller.error(new Error("body longer than Content-Length"));
        return;
      }
      crc = crc32Update(crc, chunk);
      await digestWriter.write(chunk);
      if (probeBytes < HEAD_PROBE_BYTES) {
        probe.push(chunk.slice(0, HEAD_PROBE_BYTES - probeBytes));
        probeBytes += Math.min(chunk.byteLength, HEAD_PROBE_BYTES - probeBytes);
      }
      controller.enqueue(chunk);
    },
    async cancel(reason) {
      try { await reader.cancel(reason); } catch { /* already closed */ }
    },
  });
  // R2 needs a known length for a stream. FixedLengthStream also rejects a body
  // that is shorter or longer than Content-Length.
  const fixed = new FixedLengthStream(length);
  try {
    await Promise.all([
      source.pipeTo(fixed.writable),
      bucket.put(key, fixed.readable, { httpMetadata: { contentType } }),
    ]);
  } catch {
    await dropUpload();
    return host.json({ error: "cloud_upload_incomplete" }, 400);
  }
  if (total !== length) {
    await dropUpload();
    return host.json({ error: "cloud_upload_incomplete" }, 400);
  }
  // Deletion or a purge may have started while the bytes were streaming.
  if (await cloudWritesFrozen(db, accountId, host.now)) {
    await dropUpload();
    return frozen(host);
  }
  const sha256 = hex(await digest.digest);
  const { width, height } = imageSize(contentType, concat(probe, probeBytes));
  const title = cleanTitle(url.searchParams.get("title"), "未命名");
  const now = host.now;
  // Book the real byte count in one statement so two parallel uploads cannot both pass the quota.
  // The same statement refuses a frozen or already removed account, and an upload whose pending row
  // is gone or taken by the cron reclaim. The pending row is removed in the same batch, only when booked.
  let inserted: D1Result;
  try {
    [inserted] = await db.batch([
      db.prepare(
        `INSERT INTO cloud_items (id, account_id, title, bytes, sha256, crc32, content_type, width, height, created_at)
         SELECT ?3, ?1, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11
          WHERE NOT ${CLOUD_FROZEN_SQL}
            AND EXISTS (SELECT 1 FROM accounts WHERE id = ?1)
            AND EXISTS (SELECT 1 FROM pending_uploads WHERE item_id = ?3 AND reclaim_started_at IS NULL)
            AND (SELECT COALESCE(SUM(bytes), 0) FROM cloud_items WHERE account_id = ?1 AND deleted_at IS NULL) + ?5
                <= COALESCE((SELECT quota_bytes FROM cloud_accounts WHERE account_id = ?1), ?12)`,
      ).bind(
        accountId, staleClaim, itemId, title, total, sha256, crc32Final(crc), contentType, width, height, now, CLOUD_DEFAULT_QUOTA_BYTES,
      ),
      db.prepare("DELETE FROM pending_uploads WHERE item_id = ?1 AND EXISTS (SELECT 1 FROM cloud_items WHERE id = ?1)").bind(itemId),
    ]);
  } catch (error) {
    // Unknown outcome. Drop the object only when D1 shows the row was not booked; otherwise the cron decides.
    try {
      const booked = await db.prepare("SELECT 1 AS booked FROM cloud_items WHERE id = ?").bind(itemId).first();
      if (!booked) await dropUpload();
    } catch { /* pending_uploads keeps it for the cron */ }
    console.error(JSON.stringify({ kind: "cloud_upload_booking_failed", error: String(error) }));
    return host.json({ error: "cloud_upload_failed" }, 500);
  }
  if ((inserted.meta.changes ?? 0) !== 1) {
    const state = await db.prepare(
      `SELECT (SELECT reclaim_started_at IS NULL FROM pending_uploads WHERE item_id = ?2) AS ours,
              EXISTS (SELECT 1 FROM accounts WHERE id = ?1) AS account`,
    ).bind(accountId, itemId).first<{ ours: number | null; account: number }>();
    if (Number(state?.ours ?? 0) !== 1) {
      // The cron reclaim has taken (or already removed) the pending row. Drop the object here too.
      // If that fails, record the key again. Raising version voids a reclaim that read the row
      // before the object landed, so its delete leaves the row for a later reclaim.
      try { await bucket.delete(key); } catch { await recordKeyAgain(); }
      return host.json({ error: "cloud_upload_expired" }, 409);
    }
    // The pending row stays until the object is confirmed gone, so a failed delete is retried by the cron.
    await dropUpload();
    if (Number(state?.account ?? 0) !== 1 || await cloudWritesFrozen(db, accountId, host.now)) return frozen(host);
    return quotaExceeded(host, await usageOf(db, accountId), total);
  }
  const row: CloudItemRow = {
    id: itemId, account_id: accountId, title, bytes: total, sha256, crc32: crc32Final(crc),
    content_type: contentType, width, height, created_at: now, deleted_at: null,
  };
  return host.json({ item: itemPayload(row), usage: await usagePayload(db, accountId, access) }, 201);
}

async function liveItems(db: D1Database, accountId: string): Promise<CloudItemRow[]> {
  const rows = await db.prepare(
    `SELECT id, account_id, title, bytes, sha256, crc32, content_type, width, height, created_at, deleted_at
       FROM cloud_items WHERE account_id = ?1 AND deleted_at IS NULL AND ${notPurgingSql("?1")}
      ORDER BY created_at DESC, id`,
  ).bind(accountId).all<CloudItemRow>();
  return rows.results;
}

async function liveItem(db: D1Database, accountId: string, itemId: string): Promise<CloudItemRow | null> {
  return db.prepare(
    `SELECT id, account_id, title, bytes, sha256, crc32, content_type, width, height, created_at, deleted_at
       FROM cloud_items WHERE id = ?1 AND account_id = ?2 AND deleted_at IS NULL AND ${notPurgingSql("?2")}`,
  ).bind(itemId, accountId).first<CloudItemRow>();
}

async function listItems(host: CloudHost, accountId: string, access: CloudAccess): Promise<Response> {
  const items = await liveItems(host.env.DB, accountId);
  return host.json({ items: items.map(itemPayload), usage: await usagePayload(host.env.DB, accountId, access) }, 200);
}

export function fileResponse(
  object: R2ObjectBody,
  row: CloudItemRow,
  disposition: "attachment" | "inline",
  headers: Record<string, string>,
): Response {
  return new Response(object.body, {
    status: 200,
    headers: {
      ...headers,
      "content-type": row.content_type,
      "content-length": String(object.size),
      "content-disposition": contentDisposition(disposition, downloadName(row.title, row.content_type)),
      "x-content-type-options": "nosniff",
    },
  });
}

async function downloadItem(host: CloudHost, bucket: R2Bucket, accountId: string, itemId: string): Promise<Response> {
  const row = await liveItem(host.env.DB, accountId, itemId);
  if (!row) return host.json({ error: "not_found" }, 404);
  const object = await bucket.get(objectKey(accountId, row.id, "original"));
  if (!object) return host.json({ error: "not_found" }, 404);
  return fileResponse(object, row, "attachment", { ...host.corsHeaders, "cache-control": "private, no-store" });
}

async function deleteItem(host: CloudHost, bucket: R2Bucket, accountId: string, access: CloudAccess, itemId: string): Promise<Response> {
  const db = host.env.DB;
  const row = await liveItem(db, accountId, itemId);
  if (!row) return host.json({ error: "not_found" }, 404);
  await bucket.delete([objectKey(accountId, row.id, "original"), objectKey(accountId, row.id, "thumb")]);
  await db.batch([
    db.prepare("DELETE FROM share_items WHERE item_id = ?").bind(row.id),
    db.prepare("UPDATE cloud_items SET deleted_at = ? WHERE id = ? AND account_id = ? AND deleted_at IS NULL")
      .bind(host.now, row.id, accountId),
  ]);
  return host.json({ ok: true, usage: await usagePayload(db, accountId, access) }, 200);
}

export type ZipOutcome = Response | "too_large" | "all_missing";

function missingFilesText(rows: CloudItemRow[]): string {
  return [
    "以下文件在云空间里有记录，但原件已经找不到，没有放进这个 zip：",
    "",
    ...rows.map((row) => `${row.title}（id: ${row.id}）`),
    "",
  ].join("\r\n");
}

/**
 * Streams a stored zip of the given rows. Rows whose original is missing from
 * R2 are listed in 缺失文件.txt at the zip root and counted in X-Missing-Count.
 * Every row missing gives "all_missing".
 */
export async function zipResponse(
  bucket: R2Bucket,
  rows: CloudItemRow[],
  filename: string,
  headers: Record<string, string>,
  now: number,
): Promise<ZipOutcome> {
  const total = rows.reduce((sum, row) => sum + row.bytes, 0);
  if (rows.length + 1 > ZIP_MAX_ENTRIES || total > ZIP_MAX_BYTES) return "too_large";
  // One list per 1000 objects instead of a HEAD per item.
  const present = new Set<string>();
  for (const accountId of new Set(rows.map((row) => row.account_id))) {
    for (const key of await accountObjectKeys(bucket, accountId)) present.add(key);
  }
  const missing = rows.filter((row) => !present.has(objectKey(row.account_id, row.id, "original")));
  if (rows.length > 0 && missing.length === rows.length) return "all_missing";
  const available = rows.filter((row) => present.has(objectKey(row.account_id, row.id, "original")));
  // Reserve the report name first so no file can take it.
  const names = uniqueZipNames([MISSING_FILES_NAME, ...available.map((row) => downloadName(row.title, row.content_type))]).slice(1);
  const vanished: CloudItemRow[] = [];
  const stream = zipStream(available.map((row, index) => ({
    name: names[index],
    size: row.bytes,
    crc32: row.crc32,
    modifiedAt: row.created_at,
    open: async () => {
      const body = (await bucket.get(objectKey(row.account_id, row.id, "original")))?.body ?? null;
      // Removed between the listing and the read: report it in the same file.
      if (!body) vanished.push(row);
      return body;
    },
  })), () => {
    const lost = [...missing, ...vanished];
    return lost.length === 0
      ? null
      : { name: MISSING_FILES_NAME, bytes: new TextEncoder().encode(missingFilesText(lost)), modifiedAt: now };
  });
  return new Response(stream, {
    status: 200,
    headers: {
      ...headers,
      "content-type": "application/zip",
      "content-disposition": contentDisposition("attachment", filename),
      "cache-control": "private, no-store",
      "x-missing-count": String(missing.length),
      "access-control-expose-headers": "X-Missing-Count",
    },
  });
}

async function exportAll(host: CloudHost, bucket: R2Bucket, accountId: string): Promise<Response> {
  const rows = await liveItems(host.env.DB, accountId);
  const day = new Date(host.now * 1000).toISOString().slice(0, 10).replaceAll("-", "");
  const outcome = await zipResponse(bucket, rows, `living-scroll-cloud-${day}.zip`, host.corsHeaders, host.now);
  if (outcome === "too_large") return host.json({ error: "cloud_export_too_large" }, 413);
  if (outcome === "all_missing") return host.json({ error: "cloud_export_files_missing", missing_count: rows.length }, 502);
  return outcome;
}

function shareStatus(row: SharePackageRow, access: CloudAccess, now: number): string {
  if (row.revoked_at !== null) return "revoked";
  if (shareExpired(row.expires_at, now)) return "expired";
  if (row.expires_at === null && access.state !== "active") return "suspended";
  return "active";
}

function sharePayload(row: SharePackageRow, itemCount: number, access: CloudAccess, host: CloudHost): Record<string, unknown> {
  const urls = shareUrls(publicApiOrigin(host.env), row.slug);
  return {
    id: row.id,
    slug: row.slug,
    url: urls.url,
    title: row.title,
    item_count: itemCount,
    include_summary: false,
    status: shareStatus(row, access, host.now),
    expires_at: isoOrNull(row.expires_at),
    revoked_at: isoOrNull(row.revoked_at),
    created_at: isoOrNull(row.created_at),
    last_access_at: isoOrNull(row.last_access_at),
    access_count: row.access_count,
  };
}

function expiryText(expiresAt: number | null): string {
  if (expiresAt === null) return "长期有效（会员在期内）";
  const iso = isoOrNull(expiresAt);
  if (iso === null) return "已失效";
  return `有效期至 ${iso.replace("T", " ").slice(0, 16)} UTC`;
}

export function shareCopyTexts(
  apiOrigin: string,
  slug: string,
  key: string,
  title: string,
  itemCount: number,
  expiresAt: number | null,
): { copy_for_people: string; copy_for_ai: string } {
  const { url, manifestUrl, mcpUrl } = shareUrls(apiOrigin, slug);
  const people = [
    `我用卷轴PDF分享了「${title}」给你（${itemCount} 个文件）：`,
    url,
    `提取码：${groupKey(key)}`,
    `（${expiryText(expiresAt)}）`,
  ].join("\n");
  const ai = [
    `这是一个私密分享包「${title}」，里面有 ${itemCount} 个文件（长截图图片或 PDF）。请读取这些文件。`,
    `分享链接：${url}`,
    `密钥：${key}`,
    `取法：能用 MCP 就连 ${mcpUrl} ，调用 get_share_manifest(url_or_slug="${url}", key="${key}") 拿到清单，再用 get_share_item(url_or_slug, key, item_id) 逐个读取；`,
    `不能用 MCP 时：能带请求头的客户端，建议 GET ${manifestUrl} 并带请求头 Authorization: Bearer ${key}（密钥不会出现在网址里），再带同样的请求头按每个条目的 download_url 下载原文件；`,
    `只能打开网址的，再用 ${manifestUrl}?key=${key} ，这时清单里的 download_url 自带 10 分钟有效的下载令牌，过期请重新取清单。`,
    `${expiryText(expiresAt)}。`,
  ].join("\n");
  return { copy_for_people: people, copy_for_ai: ai };
}

async function readBody(request: Request): Promise<Record<string, unknown> | null> {
  const declared = declaredLength(request);
  if (declared !== null && declared > 64 * 1024) return null;
  try {
    const text = await request.text();
    if (text.length > 64 * 1024) return null;
    const value = JSON.parse(text) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function createShare(request: Request, host: CloudHost, accountId: string, access: CloudAccess): Promise<Response> {
  if (access.state !== "active") return host.json({ error: "cloud_read_only", grace_ends_at: isoOrNull(access.graceEndsAt) }, 403);
  if (await cloudWritesFrozen(host.env.DB, accountId, host.now)) return frozen(host);
  const body = await readBody(request);
  const rawIds = Array.isArray(body?.item_ids) ? body.item_ids : null;
  if (!rawIds || rawIds.length === 0 || rawIds.length > SHARE_MAX_ITEMS || rawIds.some((id) => typeof id !== "string" || id.length > 100)) {
    return host.json({ error: "invalid_item_ids", max_items: SHARE_MAX_ITEMS }, 400);
  }
  const itemIds = [...new Set(rawIds as string[])];
  const expiresIn = body?.expires_in === undefined || body?.expires_in === null ? "7d" : body.expires_in;
  if (typeof expiresIn !== "string" || !Object.hasOwn(SHARE_TTLS, expiresIn)) {
    return host.json({ error: "invalid_expires_in", allowed: Object.keys(SHARE_TTLS) }, 400);
  }
  const db = host.env.DB;
  const placeholders = itemIds.map(() => "?").join(", ");
  const found = await db.prepare(
    `SELECT id, title FROM cloud_items WHERE account_id = ? AND deleted_at IS NULL AND id IN (${placeholders})`,
  ).bind(accountId, ...itemIds).all<{ id: string; title: string }>();
  const titles = new Map(found.results.map((row) => [row.id, row.title]));
  if (titles.size !== itemIds.length) return host.json({ error: "invalid_item_ids", max_items: SHARE_MAX_ITEMS }, 400);
  const now = host.now;
  const ttl = SHARE_TTLS[expiresIn];
  const expiresAt = ttl === null ? null : now + ttl;
  const fallbackTitle = itemIds.length === 1 ? titles.get(itemIds[0]) ?? "分享" : `${itemIds.length} 个文件`;
  const title = cleanTitle(body?.title, fallbackTitle);
  const id = crypto.randomUUID();
  const slug = base32(randomBytes(SHARE_SLUG_BYTES));
  const key = base32(randomBytes(SHARE_SECRET_BYTES));
  const secretHash = await hashSecret(`share:${key}`, host.pepper);
  // Checked again inside the batch: deletion or a purge may have started since the check at the top.
  const [created] = await db.batch([
    db.prepare(
      `INSERT INTO share_packages (id, account_id, slug, secret_hash, title, include_summary, expires_at, created_at, access_count)
       SELECT ?3, ?1, ?4, ?5, ?6, 0, ?7, ?8, 0 WHERE NOT ${CLOUD_FROZEN_SQL}`,
    ).bind(accountId, now - PURGE_CLAIM_STALE_SECONDS, id, slug, secretHash, title, expiresAt, now),
    ...itemIds.map((itemId, sort) => db.prepare(
      "INSERT INTO share_items (package_id, item_id, sort) SELECT ?1, ?2, ?3 WHERE EXISTS (SELECT 1 FROM share_packages WHERE id = ?1)",
    ).bind(id, itemId, sort)),
  ]);
  if ((created.meta.changes ?? 0) !== 1) return frozen(host);
  const row: SharePackageRow = {
    id, account_id: accountId, slug, secret_hash: secretHash, title, include_summary: 0, expires_at: expiresAt,
    revoked_at: null, created_at: now, last_access_at: null, access_count: 0,
  };
  const apiOrigin = publicApiOrigin(host.env);
  const urls = shareUrls(apiOrigin, slug);
  return host.json({
    share: sharePayload(row, itemIds.length, access, host),
    // The plain key is returned here once. Only its peppered hash is stored.
    key,
    key_display: groupKey(key),
    url: urls.url,
    manifest_url: urls.manifestUrl,
    mcp_url: urls.mcpUrl,
    ...shareCopyTexts(apiOrigin, slug, key, title, itemIds.length, expiresAt),
  }, 201);
}

async function listShares(host: CloudHost, accountId: string, access: CloudAccess): Promise<Response> {
  const rows = await host.env.DB.prepare(
    `SELECT p.id, p.account_id, p.slug, p.secret_hash, p.title, p.include_summary, p.expires_at, p.revoked_at,
            p.created_at, p.last_access_at, p.access_count,
            (SELECT COUNT(*) FROM share_items si JOIN cloud_items c ON c.id = si.item_id
              WHERE si.package_id = p.id AND c.deleted_at IS NULL) AS item_count
       FROM share_packages p WHERE p.account_id = ?1 AND ${notPurgingSql("?1")} ORDER BY p.created_at DESC, p.id`,
  ).bind(accountId).all<SharePackageRow & { item_count: number }>();
  return host.json({ shares: rows.results.map((row) => sharePayload(row, Number(row.item_count), access, host)) }, 200);
}

async function revokeShare(host: CloudHost, accountId: string, shareId: string): Promise<Response> {
  const db = host.env.DB;
  const existing = await db.prepare("SELECT revoked_at FROM share_packages WHERE id = ? AND account_id = ?")
    .bind(shareId, accountId).first<{ revoked_at: number | null }>();
  if (!existing) return host.json({ error: "not_found" }, 404);
  if (existing.revoked_at === null) {
    await db.prepare("UPDATE share_packages SET revoked_at = ? WHERE id = ? AND account_id = ? AND revoked_at IS NULL")
      .bind(host.now, shareId, accountId).run();
  }
  return host.json({ ok: true }, 200);
}

export type MaintenanceResult = {
  /** Accounts looked at in this run. */
  checked: number;
  purged: number;
  notices: number;
  /** Accounts or reminders that failed and were skipped; they are retried on a later run. */
  failed: number;
  /** Pending uploads older than an hour that were cleaned up. */
  reclaimed: number;
  /** Account deletions left in deleting for over 24 hours that this run finished. */
  deletions_resumed: number;
  /** Trashed items moved back for accounts whose cleanup was stopped. */
  restored: number;
  /** D1 statements this run used. */
  queries: number;
  /** True when the cursor reached the last account and starts over next run. */
  wrapped: boolean;
};

const MAINTENANCE_PAGE = 100;
/** Workers allow 1000 D1 queries per invocation. Keep a margin. */
const MAINTENANCE_QUERY_BUDGET = 900;
/**
 * Upper bound of D1 statements one account can use. A purge: claim 1,
 * membership 3, start 1, scope 1, per batch a check plus at most 6 (a move to
 * trash: lease batch 2, two mark checks, lease clear; a stage two batch:
 * unmark 1, row batch 2), so 7 x PURGE_BATCHES_PER_RUN = 28, final batch 4,
 * abort or release 1, a restore after an abort 3 = 42.
 */
const MAINTENANCE_ACCOUNT_COST = 44;
/** Items one batch moves to trash or deletes from trash (two keys each). */
const PURGE_BATCH_ITEMS = 25;
/** Batches one account gets per run; the rest waits for the next run (purge_started_at stays). */
const PURGE_BATCHES_PER_RUN = 4;
/** Items one cron run may copy, moving to trash and restoring together (an R2 get and put per object). */
const TRASH_COPIES_PER_RUN = 100;
/** Accounts with a stopped cleanup that one restore sweep looks at (at most 3 D1 statements each). */
const RESTORE_ACCOUNTS_PER_RUN = 10;
const MAINTENANCE_CURSOR = "account_cursor";
/** Stuck deletions finished per run, and the D1 statements one may use (lookups plus the row batch). */
const DELETION_RESUME_PAGE = 10;
const DELETION_RESUME_COST = 40;

function logPurgeDisabled(accountId: string, graceEndsAt: number | null): void {
  console.log(JSON.stringify({ kind: "cloud_purge_disabled", account_id: accountId, grace_ends_at: graceEndsAt }));
}

/** Finishes account deletions stuck in deleting since before olderThan. resume throws on failure. */
export type DeletionResume = {
  olderThan: number;
  resume: (db: D1Database, bucket: R2Bucket, accountId: string, now: number) => Promise<void>;
};

/** Wraps a D1 binding and counts every statement run on it, batch members included. */
export function countingD1(inner: D1Database): { db: D1Database; count: () => number } {
  let count = 0;
  const unwrap = new WeakMap<object, D1PreparedStatement>();
  const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
    const wrapped = {
      bind: (...values: unknown[]) => wrap(statement.bind(...values)),
      first: (column?: string) => { count += 1; return column === undefined ? statement.first() : statement.first(column); },
      run: () => { count += 1; return statement.run(); },
      all: () => { count += 1; return statement.all(); },
      raw: (options?: { columnNames?: boolean }) => { count += 1; return statement.raw(options as { columnNames: true }); },
    };
    unwrap.set(wrapped, statement);
    return wrapped as unknown as D1PreparedStatement;
  };
  const db = {
    prepare: (sql: string) => wrap(inner.prepare(sql)),
    batch: (statements: D1PreparedStatement[]) => {
      count += statements.length;
      return inner.batch(statements.map((statement) => unwrap.get(statement) ?? statement));
    },
    exec: (sql: string) => { count += 1; return inner.exec(sql); },
  };
  return { db: db as unknown as D1Database, count: () => count };
}

/**
 * Cron Trigger body. Walks accounts with cloud data in account_id order,
 * at most 100 per run, resuming from a cursor stored in D1:
 * active members clear old reminder and claim marks; lapsed accounts inside
 * the 30 day grace get a 7 day and a 1 day reminder (sent first, marked
 * after); accounts past grace are claimed, checked again, and purged within
 * the claimed scope. One account failing is logged and skipped.
 */
export async function runCloudMaintenance(
  env: Env,
  now: number,
  membershipMany: MembershipBatchLookup,
  notifier: CloudNotifier,
  deletions?: DeletionResume,
): Promise<MaintenanceResult> {
  const counter = countingD1(env.DB);
  const db = counter.db;
  const bucket = env.SCROLL_CLOUD;
  const purgeEnabled = cloudPurgeEnabled(env);
  const run: PurgeRun = { copiesLeft: TRASH_COPIES_PER_RUN };
  const result: MaintenanceResult = {
    checked: 0, purged: 0, notices: 0, failed: 0, reclaimed: 0, deletions_resumed: 0, restored: 0,
    queries: 0, wrapped: false,
  };
  await db.prepare("DELETE FROM share_locks WHERE locked_until <= ?1 AND window_started_at <= ?2")
    .bind(now, now - SHARE_FAIL_WINDOW_SECONDS).run();
  if (bucket) {
    try { result.reclaimed = await reclaimPendingUploads(db, bucket, now); } catch (error) {
      result.failed += 1;
      console.error(JSON.stringify({ kind: "cloud_pending_reclaim_failed", error: String(error) }));
    }
  }
  // Billing was settled before deleting_at was written, so only the R2 and D1 steps remain.
  // Without a bucket the rows stay, as DELETE /account would refuse with 503.
  if (bucket && deletions) {
    const stuck = await db.prepare(
      `SELECT account_id FROM cloud_accounts WHERE deleting_at IS NOT NULL AND deleting_at <= ?
        ORDER BY deleting_at, account_id LIMIT ?`,
    ).bind(deletions.olderThan, DELETION_RESUME_PAGE).all<{ account_id: string }>();
    for (const { account_id: accountId } of stuck.results) {
      if (counter.count() + DELETION_RESUME_COST > MAINTENANCE_QUERY_BUDGET / 2) break;
      try {
        await deletions.resume(db, bucket, accountId, now);
        result.deletions_resumed += 1;
      } catch (error) {
        result.failed += 1;
        console.error(JSON.stringify({ kind: "account_delete_resume_failed", account_id: accountId, error: String(error) }));
      }
    }
  }
  const cursor = (await db.prepare("SELECT value FROM cloud_maintenance_state WHERE name = ?")
    .bind(MAINTENANCE_CURSOR).first<{ value: string }>())?.value ?? "";
  // Soft-deleted items count too, so an account whose items were all deleted is still cleaned up.
  const page = await db.prepare(
    `SELECT account_id FROM (
       SELECT account_id FROM cloud_items
       UNION SELECT account_id FROM share_packages
       UNION SELECT account_id FROM pending_uploads
       UNION SELECT account_id FROM cloud_accounts WHERE purge_claimed_at IS NOT NULL OR purge_started_at IS NOT NULL
     ) WHERE account_id > ? ORDER BY account_id LIMIT ?`,
  ).bind(cursor, MAINTENANCE_PAGE).all<{ account_id: string }>();
  const ids = page.results.map((row) => row.account_id);
  const memberships = ids.length > 0 ? await membershipMany(db, ids) : new Map();
  type Marks = {
    account_id: string; notice_grace_ends_at: number | null; notice_7d_at: number | null; notice_1d_at: number | null;
    purge_claimed_at: number | null; purge_started_at: number | null;
  };
  const marks = new Map<string, Marks>();
  for (const part of chunks(ids, 50)) {
    const rows = await db.prepare(
      `SELECT account_id, notice_grace_ends_at, notice_7d_at, notice_1d_at, purge_claimed_at, purge_started_at
         FROM cloud_accounts WHERE account_id IN (${part.map(() => "?").join(", ")})`,
    ).bind(...part).all<Marks>();
    for (const row of rows.results) marks.set(row.account_id, row);
  }
  const activeWithMarks = ids.filter((id) => {
    const mark = marks.get(id);
    return memberships.get(id)?.active && mark
      && (mark.notice_grace_ends_at !== null || mark.purge_claimed_at !== null || mark.purge_started_at !== null);
  });
  // A member again: notices and any cleanup stop, a started one included (revision 18).
  for (const part of chunks(activeWithMarks, 50)) {
    await db.prepare(
      `UPDATE cloud_accounts SET notice_grace_ends_at = NULL, notice_7d_at = NULL, notice_1d_at = NULL,
              purge_aborted_at = CASE WHEN purge_started_at IS NOT NULL THEN ?1 ELSE purge_aborted_at END,
              purge_claimed_at = NULL, purge_started_at = NULL, updated_at = ?1
        WHERE account_id IN (${part.map(() => "?").join(", ")})`,
    ).bind(now, ...part).run();
    for (const id of part) {
      const mark = marks.get(id);
      if (mark) { mark.purge_claimed_at = null; mark.purge_started_at = null; }
    }
  }

  // Trash goes back for accounts whose cleanup was stopped: the aborts above, or a membership
  // write whose restore did not finish. Runs whether or not cleanup is enabled.
  if (bucket) {
    try {
      result.restored = await restoreStoppedPurges(db, bucket, now, RESTORE_ACCOUNTS_PER_RUN, run.copiesLeft);
    } catch (error) {
      result.failed += 1;
      console.error(JSON.stringify({ kind: "cloud_restore_sweep_failed", error: String(error) }));
    }
    run.copiesLeft = Math.max(0, run.copiesLeft - result.restored);
  }
  let last = cursor;
  let stopped = false;
  for (const accountId of ids) {
    // Leave room for this account and the cursor write.
    if (counter.count() + MAINTENANCE_ACCOUNT_COST + 1 > MAINTENANCE_QUERY_BUDGET) { stopped = true; break; }
    result.checked += 1;
    try {
      const snapshot = memberships.get(accountId) ?? null;
      // A started purge goes on only after the same fresh check as a new one (purgeClaimed).
      if (marks.get(accountId)?.purge_started_at != null) {
        if (!purgeEnabled) logPurgeDisabled(accountId, null);
        else if (bucket && await purgeLapsedAccount(db, bucket, accountId, now, membershipMany, run)) result.purged += 1;
        continue;
      }
      // No account row: only orphaned pending uploads, which the reclaim above handles.
      if (!snapshot) continue;
      const access = cloudAccessFrom(snapshot, now);
      if (access.state === "active") continue;
      if (access.state === "none") {
        if (!bucket) continue; // Never drop rows while their objects cannot be removed.
        // Revision 19: off by default. The account stays as it is; nothing in R2 or cloud_items is touched.
        if (!purgeEnabled) { logPurgeDisabled(accountId, access.graceEndsAt ?? null); continue; }
        if (await purgeLapsedAccount(db, bucket, accountId, now, membershipMany, run)) result.purged += 1;
        continue;
      }
      const graceEndsAt = access.graceEndsAt ?? now;
      const mark = marks.get(accountId);
      const samePeriod = mark?.notice_grace_ends_at === graceEndsAt;
      let notice7 = samePeriod ? mark?.notice_7d_at ?? null : null;
      let notice1 = samePeriod ? mark?.notice_1d_at ?? null : null;
      const remaining = graceEndsAt - now;
      const due: Array<"7d" | "1d"> = [];
      if (remaining <= CLOUD_NOTICE_7D_SECONDS && notice7 === null) due.push("7d");
      if (remaining <= CLOUD_NOTICE_1D_SECONDS && notice1 === null) due.push("1d");
      let sent = 0;
      // Send first, mark after: a failed send leaves the stage unmarked for the next run.
      for (const stage of due) {
        try {
          await notifier.notifyCloudExpiry({ accountId, email: snapshot.email, stage, deleteAt: graceEndsAt });
        } catch (error) {
          result.failed += 1;
          console.error(JSON.stringify({ kind: "cloud_expiry_notice_failed", account_id: accountId, stage, error: String(error) }));
          continue;
        }
        sent += 1;
        result.notices += 1;
        if (stage === "7d") notice7 = now;
        else notice1 = now;
      }
      if (sent === 0 && samePeriod) continue;
      await db.prepare(
        `INSERT INTO cloud_accounts (account_id, quota_bytes, notice_grace_ends_at, notice_7d_at, notice_1d_at, updated_at)
         VALUES (?, NULL, ?, ?, ?, ?)
         ON CONFLICT(account_id) DO UPDATE SET
           notice_grace_ends_at = excluded.notice_grace_ends_at,
           notice_7d_at = excluded.notice_7d_at,
           notice_1d_at = excluded.notice_1d_at,
           updated_at = excluded.updated_at`,
      ).bind(accountId, graceEndsAt, notice7, notice1, now).run();
    } catch (error) {
      result.failed += 1;
      console.error(JSON.stringify({ kind: "cloud_maintenance_account_failed", account_id: accountId, error: String(error) }));
    } finally {
      last = accountId;
    }
  }
  result.wrapped = !stopped && ids.length < MAINTENANCE_PAGE;
  await db.prepare(
    `INSERT INTO cloud_maintenance_state (name, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).bind(MAINTENANCE_CURSOR, result.wrapped ? "" : last, now).run();
  result.queries = counter.count();
  return result;
}

/**
 * Pending uploads older than PENDING_UPLOAD_TTL_SECONDS (24 hours), whether or
 * not the account still exists. Each row is first taken (reclaim_started_at),
 * which makes a late booking of that upload fail. A booked item keeps its
 * object. Otherwise R2 is asked (HEAD) whether the object exists; one that
 * exists is deleted and checked again. The row goes only once R2 says the
 * object is absent, and only if its version is still the one read here (an
 * upload that recorded its key again in between raised it); a failed delete
 * or check keeps the row for the next run.
 */
async function reclaimPendingUploads(db: D1Database, bucket: R2Bucket, now: number): Promise<number> {
  const cutoff = now - PENDING_UPLOAD_TTL_SECONDS;
  const rows = await db.prepare(
    "SELECT item_id, object_key, version FROM pending_uploads WHERE created_at <= ? ORDER BY created_at LIMIT 100",
  ).bind(cutoff).all<{ item_id: string; object_key: string; version: number }>();
  if (rows.results.length === 0) return 0;
  const ids = rows.results.map((row) => row.item_id);
  for (const part of chunks(ids, 50)) {
    await db.prepare(
      `UPDATE pending_uploads SET reclaim_started_at = COALESCE(reclaim_started_at, ?)
        WHERE created_at <= ? AND item_id IN (${part.map(() => "?").join(", ")})`,
    ).bind(now, cutoff, ...part).run();
  }
  const booked = new Set<string>();
  for (const part of chunks(ids, 50)) {
    const found = await db.prepare(`SELECT id FROM cloud_items WHERE id IN (${part.map(() => "?").join(", ")})`)
      .bind(...part).all<{ id: string }>();
    for (const row of found.results) booked.add(row.id);
  }
  const done: Array<{ item_id: string; version: number }> = [];
  for (const row of rows.results) {
    if (booked.has(row.item_id)) { done.push(row); continue; }
    try {
      if (await bucket.head(row.object_key)) {
        await bucket.delete(row.object_key);
        if (await bucket.head(row.object_key)) throw new Error("object still present after delete");
      }
      done.push(row);
    } catch (error) {
      console.error(JSON.stringify({ kind: "cloud_pending_object_delete_failed", item_id: row.item_id, error: String(error) }));
    }
  }
  let removed = 0;
  for (const part of chunks(done, 50)) {
    const result = await db.prepare(
      `DELETE FROM pending_uploads WHERE (item_id, version) IN (VALUES ${part.map(() => "(?, ?)").join(", ")})`,
    ).bind(...part.flatMap((row) => [row.item_id, row.version])).run();
    removed += result.meta.changes ?? 0;
  }
  return removed;
}

/**
 * Claim, check again, mark the start, then two stages within the claim
 * (revision 19). Stage one moves each item's objects to trash and marks the
 * row trashed; stage two, 7 days after both the move and the start, deletes
 * the trash copies and the rows. Every run, new or resumed, checks the
 * membership fresh (cloud_retain_until included); if the cloud is still kept
 * the purge is aborted and the trash moved back. Before each batch it reads
 * the marks and cloud_retain_until again: a membership write clears the marks
 * in its own batch, and then nothing more moves and the trash goes back. When
 * everything in scope is gone, one batch drops the shares and the marks.
 * Runs only when CLOUD_PURGE_ENABLED is on.
 */
async function purgeLapsedAccount(
  db: D1Database,
  bucket: R2Bucket,
  accountId: string,
  now: number,
  membershipMany: MembershipBatchLookup,
  run: PurgeRun,
): Promise<boolean> {
  const claim = await db.prepare(
    `INSERT INTO cloud_accounts (account_id, quota_bytes, updated_at, purge_claimed_at) VALUES (?1, NULL, ?2, ?2)
     ON CONFLICT(account_id) DO UPDATE SET purge_claimed_at = excluded.purge_claimed_at, updated_at = excluded.updated_at
      WHERE cloud_accounts.purge_claimed_at IS NULL OR cloud_accounts.purge_claimed_at <= ?3
     RETURNING purge_started_at`,
  ).bind(accountId, now, now - PURGE_CLAIM_STALE_SECONDS).first<{ purge_started_at: number | null }>();
  if (!claim) return false;
  const release = () => db.prepare("UPDATE cloud_accounts SET purge_claimed_at = NULL WHERE account_id = ? AND purge_claimed_at = ?")
    .bind(accountId, now).run();
  try {
    return await purgeClaimed(db, bucket, accountId, now, claim.purge_started_at ?? null, membershipMany, release, run);
  } catch (error) {
    // Before the start nothing was removed; after it, purge_started_at stays and the next run resumes.
    try { await release(); } catch { /* the claim goes stale after 30 minutes */ }
    throw error;
  }
}

async function purgeClaimed(
  db: D1Database,
  bucket: R2Bucket,
  accountId: string,
  now: number,
  startedAt: number | null,
  membershipMany: MembershipBatchLookup,
  release: () => Promise<D1Result>,
  run: PurgeRun,
): Promise<boolean> {
  const fresh = cloudAccessFrom((await membershipMany(db, [accountId])).get(accountId) ?? null, now);
  if (fresh.state !== "none") {
    // Still kept (cloud_retain_until or membership): a started purge is aborted, not resumed, and the trash goes back.
    await abortPurgeStatement(db, accountId, now).run();
    if (startedAt !== null) {
      console.error(JSON.stringify({ kind: "cloud_purge_aborted", account_id: accountId, started_at: startedAt, reason: "retained" }));
      await restoreInRun(db, bucket, accountId, now, run);
    }
    return false;
  }
  let scopeAt = startedAt;
  if (scopeAt === null) {
    // Written only while this run still holds the claim (a membership write clears it).
    const started = await db.prepare(
      "UPDATE cloud_accounts SET purge_started_at = ?2 WHERE account_id = ?1 AND purge_claimed_at = ?2 AND purge_started_at IS NULL",
    ).bind(accountId, now).run();
    if ((started.meta.changes ?? 0) !== 1) return false;
    scopeAt = now;
  }
  // Scope: what was booked before the start. Nothing newer can be booked while purge_started_at is set.
  // Pending uploads are left to the reclaim, which removes every one older than 24 hours.
  const scope = (await db.prepare("SELECT id, trashed_at FROM cloud_items WHERE account_id = ?1 AND created_at <= ?2")
    .bind(accountId, scopeAt).all<{ id: string; trashed_at: number | null }>()).results;
  // Stage two waits 7 days from both the move and this purge's start (an item left trashed by an older, stopped purge waits again).
  const dueBefore = now - CLOUD_TRASH_HOLD_SECONDS;
  const toTrash = scope.filter((row) => row.trashed_at === null).map((row) => row.id);
  const due = scopeAt <= dueBefore
    ? scope.filter((row): row is { id: string; trashed_at: number } => row.trashed_at !== null && row.trashed_at <= dueBefore)
    : [];
  const waiting = scope.length - toTrash.length - due.length;
  type Batch = { kind: "trash"; ids: string[] } | { kind: "delete"; rows: Array<{ id: string; trashed_at: number }> };
  const batches: Batch[] = [
    ...chunks(toTrash, PURGE_BATCH_ITEMS).map((ids): Batch => ({ kind: "trash", ids })),
    ...chunks(due, PURGE_BATCH_ITEMS).map((rows): Batch => ({ kind: "delete", rows })),
  ];
  const moved: string[] = [];
  const deleted: string[] = [];
  const stop = (reason: string) => {
    console.error(JSON.stringify({
      kind: "cloud_purge_aborted", account_id: accountId, started_at: scopeAt, reason, trashed_item_ids: moved, deleted_item_ids: deleted,
    }));
  };
  let complete = toTrash.length === 0 && waiting === 0;
  for (const [index, batch] of batches.entries()) {
    if (index >= PURGE_BATCHES_PER_RUN || (batch.kind === "trash" && run.copiesLeft < batch.ids.length)) { complete = false; break; }
    // The last gate before R2: the marks are still this run's and the retention is over.
    const gate = await db.prepare(
      `SELECT c.purge_claimed_at, c.purge_started_at, a.cloud_retain_until
         FROM cloud_accounts c LEFT JOIN accounts a ON a.id = c.account_id WHERE c.account_id = ?`,
    ).bind(accountId).first<{ purge_claimed_at: number | null; purge_started_at: number | null; cloud_retain_until: number | null }>();
    const retained = gate?.cloud_retain_until != null && gate.cloud_retain_until + CLOUD_GRACE_SECONDS > now;
    if (!gate || gate.purge_claimed_at !== now || gate.purge_started_at !== scopeAt || retained) {
      if (retained) await abortPurgeStatement(db, accountId, now).run();
      stop(retained ? "retained" : "marks_cleared");
      await restoreInRun(db, bucket, accountId, now, run);
      return false;
    }
    if (batch.kind === "trash") {
      run.copiesLeft -= batch.ids.length;
      if (!(await moveToTrash(db, bucket, accountId, now, scopeAt, batch.ids))) {
        stop("marks_cleared");
        await restoreInRun(db, bucket, accountId, now, run);
        return false;
      }
      moved.push(...batch.ids);
    } else {
      const gone = await deleteTrashed(db, bucket, accountId, batch.rows);
      deleted.push(...gone);
      if (gone.length !== batch.rows.length) complete = false;
    }
  }
  if (!complete) {
    // Finished batches are recorded on their rows; the next run carries on after the same fresh check.
    await release();
    return false;
  }
  const finalGuard = "EXISTS (SELECT 1 FROM cloud_accounts WHERE account_id = ?1 AND purge_claimed_at = ?2)";
  const statements = [
    db.prepare(`DELETE FROM share_items WHERE package_id IN (SELECT id FROM share_packages WHERE account_id = ?1) AND ${finalGuard}`)
      .bind(accountId, now),
    db.prepare(`DELETE FROM share_locks WHERE slug IN (SELECT slug FROM share_packages WHERE account_id = ?1) AND ${finalGuard}`)
      .bind(accountId, now),
    db.prepare(`DELETE FROM share_packages WHERE account_id = ?1 AND ${finalGuard}`).bind(accountId, now),
    db.prepare(`UPDATE cloud_accounts SET notice_grace_ends_at = NULL, notice_7d_at = NULL, notice_1d_at = NULL,
            purge_claimed_at = NULL, purge_started_at = NULL, trash_moving_at = NULL, updated_at = ?2
      WHERE account_id = ?1 AND purge_claimed_at = ?2`).bind(accountId, now),
  ];
  const results = await db.batch(statements);
  return (results.at(-1)?.meta.changes ?? 0) === 1;
}

const VARIANTS = ["original", "thumb"] as const;

/**
 * Stage one for one batch (revision 19). Takes the move lease and marks the
 * rows trashed under the purge marks, copies each object to trash, checks
 * the marks, deletes the originals, checks again. False when a membership
 * write cleared the marks: if it came while the originals were being deleted,
 * this batch is copied back here, while the lease keeps any other restore
 * from removing the trash copies. A failed copy unmarks the batch (the
 * originals were not touched) and throws.
 */
async function moveToTrash(
  db: D1Database,
  bucket: R2Bucket,
  accountId: string,
  now: number,
  scopeAt: number,
  ids: string[],
): Promise<boolean> {
  const list = ids.map((_, i) => `?${i + 4}`).join(", ");
  const [lease] = await db.batch([
    db.prepare("UPDATE cloud_accounts SET trash_moving_at = ?2 WHERE account_id = ?1 AND purge_claimed_at = ?2 AND purge_started_at = ?3")
      .bind(accountId, now, scopeAt),
    db.prepare(`UPDATE cloud_items SET trashed_at = ?2 WHERE account_id = ?1 AND trashed_at IS NULL AND id IN (${list})
        AND EXISTS (SELECT 1 FROM cloud_accounts WHERE account_id = ?1 AND trash_moving_at = ?2 AND purge_claimed_at = ?2 AND purge_started_at = ?3)`)
      .bind(accountId, now, scopeAt, ...ids),
  ]);
  if ((lease.meta.changes ?? 0) !== 1) return false;
  const clearLease = () => db.prepare("UPDATE cloud_accounts SET trash_moving_at = NULL WHERE account_id = ? AND trash_moving_at = ?")
    .bind(accountId, now);
  const marksHeld = async () => Boolean(await db.prepare(
    "SELECT 1 AS held FROM cloud_accounts WHERE account_id = ? AND purge_claimed_at = ? AND purge_started_at = ?",
  ).bind(accountId, now, scopeAt).first());
  const keys = ids.flatMap((id) => VARIANTS.map((variant) => ({
    original: objectKey(accountId, id, variant),
    trash: trashKey(accountId, id, now, variant),
  })));
  try {
    for (const key of keys) await copyObject(bucket, key.original, key.trash);
  } catch (error) {
    try {
      await db.batch([
        db.prepare(`UPDATE cloud_items SET trashed_at = NULL WHERE account_id = ?1 AND trashed_at = ?2 AND id IN (${ids.map((_, n) => `?${n + 3}`).join(", ")})`)
          .bind(accountId, now, ...ids),
        clearLease(),
      ]);
      await deleteObjects(bucket, keys.map((key) => key.trash));
    } catch {
      // Stage two finds the original still in place and unmarks the item (deleteTrashed).
    }
    throw error;
  }
  if (!(await marksHeld())) {
    await clearLease().run();
    return false;
  }
  let deleteError: unknown = null;
  try { await deleteObjects(bucket, keys.map((key) => key.original)); } catch (error) { deleteError = error; }
  if (!(await marksHeld())) {
    // A membership write came in while the originals were going: put the whole batch back.
    for (const key of keys) await copyObject(bucket, key.trash, key.original);
    await clearLease().run();
    return false;
  }
  await clearLease().run();
  if (deleteError) throw deleteError;
  return true;
}

/**
 * Stage two for one batch: deletes the trash copies and then the rows. An
 * item whose original is still at its key never finished moving; it goes back
 * to untrashed (its trash copies are dropped) and the next run moves it again.
 * Returns the ids whose rows were deleted.
 */
async function deleteTrashed(
  db: D1Database,
  bucket: R2Bucket,
  accountId: string,
  rows: Array<{ id: string; trashed_at: number }>,
): Promise<string[]> {
  const gone: typeof rows = [];
  const stale: typeof rows = [];
  for (const row of rows) (await bucket.head(objectKey(accountId, row.id, "original")) ? stale : gone).push(row);
  const pairs = (part: typeof rows) => part.map((_, i) => `(?${2 * i + 2}, ?${2 * i + 3})`).join(", ");
  const values = (part: typeof rows) => part.flatMap((row) => [row.id, row.trashed_at]);
  const trashKeys = (part: typeof rows) => part.flatMap((row) => VARIANTS.map((variant) => trashKey(accountId, row.id, row.trashed_at, variant)));
  if (stale.length > 0) {
    await db.prepare(`UPDATE cloud_items SET trashed_at = NULL WHERE account_id = ?1 AND (id, trashed_at) IN (VALUES ${pairs(stale)})`)
      .bind(accountId, ...values(stale)).run();
    await deleteObjects(bucket, trashKeys(stale));
  }
  if (gone.length === 0) return [];
  await deleteObjects(bucket, trashKeys(gone));
  const ids = gone.map((_, i) => `?${i + 2}`).join(", ");
  await db.batch([
    db.prepare(`DELETE FROM share_items WHERE item_id IN (${ids}) AND item_id IN (SELECT id FROM cloud_items WHERE account_id = ?1)`)
      .bind(accountId, ...gone.map((row) => row.id)),
    db.prepare(`DELETE FROM cloud_items WHERE account_id = ?1 AND trashed_at IS NOT NULL AND (id, trashed_at) IN (VALUES ${pairs(gone)})`)
      .bind(accountId, ...values(gone)),
  ]);
  return gone.map((row) => row.id);
}

/** Copies a cron run may still spend on moving to trash and restoring (an R2 get and put per object). */
type PurgeRun = { copiesLeft: number };

async function restoreInRun(db: D1Database, bucket: R2Bucket, accountId: string, now: number, run: PurgeRun): Promise<void> {
  const result = await restoreTrashedItems(db, bucket, accountId, now, Math.max(run.copiesLeft, PURGE_BATCH_ITEMS));
  run.copiesLeft = Math.max(0, run.copiesLeft - result.attempted);
}

export type RestoreResult = { attempted: number; restored: number };

/**
 * Moves an account's trashed items back to their keys (revision 19). Each
 * object is copied back from trash first; then, unless the cron holds a fresh
 * move lease (trash_moving_at), trashed_at is cleared and the trash copies
 * go. A copy that fails is logged and leaves the item trashed; the next
 * membership write or cron run tries again. Items the customer deleted are
 * not copied back, only their trash copies go.
 */
export async function restoreTrashedItems(
  db: D1Database,
  bucket: R2Bucket,
  accountId: string,
  now: number,
  limit = TRASH_COPIES_PER_RUN,
): Promise<RestoreResult> {
  const rows = (await db.prepare(
    "SELECT id, trashed_at, deleted_at FROM cloud_items WHERE account_id = ? AND trashed_at IS NOT NULL ORDER BY id LIMIT ?",
  ).bind(accountId, limit).all<{ id: string; trashed_at: number; deleted_at: number | null }>()).results;
  if (rows.length === 0) return { attempted: 0, restored: 0 };
  const back: typeof rows = [];
  for (const row of rows) {
    try {
      if (row.deleted_at === null) {
        for (const variant of VARIANTS) {
          const copied = await copyObject(bucket, trashKey(accountId, row.id, row.trashed_at, variant), objectKey(accountId, row.id, variant));
          if (!copied && variant === "original" && !(await bucket.head(objectKey(accountId, row.id, variant)))) {
            throw new Error("original is neither in trash nor at its key");
          }
        }
      }
      back.push(row);
    } catch (error) {
      console.error(JSON.stringify({ kind: "cloud_restore_failed", account_id: accountId, item_id: row.id, error: String(error) }));
    }
  }
  const cleared: typeof rows = [];
  for (const part of chunks(back, 50)) {
    const done = await db.prepare(
      `UPDATE cloud_items SET trashed_at = NULL
        WHERE account_id = ?1 AND (id, trashed_at) IN (VALUES ${part.map((_, i) => `(?${2 * i + 3}, ?${2 * i + 4})`).join(", ")})
          AND NOT EXISTS (SELECT 1 FROM cloud_accounts WHERE account_id = ?1 AND trash_moving_at > ?2)
        RETURNING id`,
    ).bind(accountId, now - PURGE_CLAIM_STALE_SECONDS, ...part.flatMap((row) => [row.id, row.trashed_at])).all<{ id: string }>();
    const ids = new Set(done.results.map((row) => row.id));
    cleared.push(...part.filter((row) => ids.has(row.id)));
  }
  try {
    await deleteObjects(bucket, cleared.flatMap((row) => [
      ...VARIANTS.map((variant) => trashKey(accountId, row.id, row.trashed_at, variant)),
      // A deleted item keeps no object at its key, even if a copy raced the customer's delete.
      ...(row.deleted_at === null ? [] : VARIANTS.map((variant) => objectKey(accountId, row.id, variant))),
    ]));
  } catch (error) {
    console.error(JSON.stringify({ kind: "cloud_restore_trash_left", account_id: accountId, item_ids: cleared.map((row) => row.id), error: String(error) }));
  }
  return { attempted: rows.length, restored: cleared.length };
}

/**
 * Restores accounts whose cleanup was stopped (no purge_started_at, not
 * deleting) but that still have trashed items. Called after every membership
 * write and by each cron run, so a failed restore is retried.
 */
export async function restoreStoppedPurges(
  db: D1Database,
  bucket: R2Bucket,
  now: number,
  accounts = RESTORE_ACCOUNTS_PER_RUN,
  copies = TRASH_COPIES_PER_RUN,
): Promise<number> {
  const rows = await db.prepare(
    `SELECT DISTINCT i.account_id FROM cloud_items i
      WHERE i.trashed_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM cloud_accounts c WHERE c.account_id = i.account_id
        AND (c.purge_started_at IS NOT NULL OR c.deleting_at IS NOT NULL))
      ORDER BY i.account_id LIMIT ?`,
  ).bind(accounts).all<{ account_id: string }>();
  let left = copies;
  let restored = 0;
  for (const { account_id: accountId } of rows.results) {
    if (left <= 0) break;
    const result = await restoreTrashedItems(db, bucket, accountId, now, left);
    left -= result.attempted;
    restored += result.restored;
  }
  return restored;
}
