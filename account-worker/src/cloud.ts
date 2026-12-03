// Member cloud space: upload, list, download, delete, usage, zip export,
// share package management, and the lapse maintenance run by the cron trigger.

import { base32, hashSecret, randomBytes } from "./crypto";
import {
  CLOUD_DEFAULT_QUOTA_BYTES,
  CLOUD_MAX_FILE_BYTES,
  CLOUD_NOTICE_1D_SECONDS,
  CLOUD_NOTICE_7D_SECONDS,
  SHARE_FAIL_WINDOW_SECONDS,
  SHARE_MAX_ITEMS,
  SHARE_SECRET_BYTES,
  SHARE_SLUG_BYTES,
  cloudAccessFrom,
  cloudRowDeletes,
  contentDisposition,
  downloadName,
  groupKey,
  isoOrNull,
  liveShareItems,
  objectKey,
  publicApiOrigin,
  purgeAccountObjects,
  shareUrls,
  type CloudAccess,
  type CloudContentType,
  type CloudItemRow,
  type MembershipLookup,
  type SharePackageRow,
  cleanTitle,
} from "./cloud-common";
import { ZIP_MAX_BYTES, ZIP_MAX_ENTRIES, crc32Final, crc32Update, uniqueZipNames, zipStream } from "./zip";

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
            (SELECT quota_bytes FROM cloud_accounts WHERE account_id = ?) AS quota
       FROM cloud_items WHERE account_id = ? AND deleted_at IS NULL`,
  ).bind(accountId, accountId).first<{ used: number; count: number; quota: number | null }>();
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
    try { await bucket.delete(key); } catch { /* best effort */ }
    return host.json({ error: "cloud_upload_incomplete" }, 400);
  }
  if (total !== length) {
    await bucket.delete(key);
    return host.json({ error: "cloud_upload_incomplete" }, 400);
  }
  const sha256 = hex(await digest.digest);
  const { width, height } = imageSize(contentType, concat(probe, probeBytes));
  const title = cleanTitle(url.searchParams.get("title"), "未命名");
  const now = host.now;
  // Book the real byte count in one statement so two parallel uploads cannot both pass the quota.
  const inserted = await db.prepare(
    `INSERT INTO cloud_items (id, account_id, title, bytes, sha256, crc32, content_type, width, height, created_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE (SELECT COALESCE(SUM(bytes), 0) FROM cloud_items WHERE account_id = ? AND deleted_at IS NULL) + ?
            <= COALESCE((SELECT quota_bytes FROM cloud_accounts WHERE account_id = ?), ?)`,
  ).bind(
    itemId, accountId, title, total, sha256, crc32Final(crc), contentType, width, height, now,
    accountId, total, accountId, CLOUD_DEFAULT_QUOTA_BYTES,
  ).run();
  if ((inserted.meta.changes ?? 0) !== 1) {
    await bucket.delete(key);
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
       FROM cloud_items WHERE account_id = ? AND deleted_at IS NULL ORDER BY created_at DESC, id`,
  ).bind(accountId).all<CloudItemRow>();
  return rows.results;
}

async function liveItem(db: D1Database, accountId: string, itemId: string): Promise<CloudItemRow | null> {
  return db.prepare(
    `SELECT id, account_id, title, bytes, sha256, crc32, content_type, width, height, created_at, deleted_at
       FROM cloud_items WHERE id = ? AND account_id = ? AND deleted_at IS NULL`,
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

/** Streams a stored zip of the given rows. Objects missing from R2 are skipped. */
export function zipResponse(
  bucket: R2Bucket,
  rows: CloudItemRow[],
  filename: string,
  headers: Record<string, string>,
): Response | null {
  const total = rows.reduce((sum, row) => sum + row.bytes, 0);
  if (rows.length > ZIP_MAX_ENTRIES || total > ZIP_MAX_BYTES) return null;
  const names = uniqueZipNames(rows.map((row) => downloadName(row.title, row.content_type)));
  const stream = zipStream(rows.map((row, index) => ({
    name: names[index],
    size: row.bytes,
    crc32: row.crc32,
    modifiedAt: row.created_at,
    open: async () => (await bucket.get(objectKey(row.account_id, row.id, "original")))?.body ?? null,
  })));
  return new Response(stream, {
    status: 200,
    headers: {
      ...headers,
      "content-type": "application/zip",
      "content-disposition": contentDisposition("attachment", filename),
      "cache-control": "private, no-store",
    },
  });
}

async function exportAll(host: CloudHost, bucket: R2Bucket, accountId: string): Promise<Response> {
  const rows = await liveItems(host.env.DB, accountId);
  const day = new Date(host.now * 1000).toISOString().slice(0, 10).replaceAll("-", "");
  return zipResponse(bucket, rows, `living-scroll-cloud-${day}.zip`, host.corsHeaders)
    ?? host.json({ error: "cloud_export_too_large" }, 413);
}

function shareStatus(row: SharePackageRow, access: CloudAccess, now: number): string {
  if (row.revoked_at !== null) return "revoked";
  if (row.expires_at !== null && row.expires_at <= now) return "expired";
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
  return `有效期至 ${new Date(expiresAt * 1000).toISOString().replace("T", " ").slice(0, 16)} UTC`;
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
    `不能用 MCP 时：能带请求头的客户端，建议 GET ${manifestUrl} 并带请求头 Authorization: Bearer ${key}（密钥不会出现在网址里）；`,
    `只能打开网址的，再用 ${manifestUrl}?key=${key} 。`,
    `manifest 是 JSON，先 GET 它，再按每个条目的 download_url 下载原文件。`,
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
  const body = await readBody(request);
  const rawIds = Array.isArray(body?.item_ids) ? body.item_ids : null;
  if (!rawIds || rawIds.length === 0 || rawIds.length > SHARE_MAX_ITEMS || rawIds.some((id) => typeof id !== "string" || id.length > 100)) {
    return host.json({ error: "invalid_item_ids", max_items: SHARE_MAX_ITEMS }, 400);
  }
  const itemIds = [...new Set(rawIds as string[])];
  const expiresIn = body?.expires_in === undefined || body?.expires_in === null ? "7d" : body.expires_in;
  if (typeof expiresIn !== "string" || !(expiresIn in SHARE_TTLS)) {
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
  await db.batch([
    db.prepare(
      `INSERT INTO share_packages (id, account_id, slug, secret_hash, title, include_summary, expires_at, created_at, access_count)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?, 0)`,
    ).bind(id, accountId, slug, secretHash, title, expiresAt, now),
    ...itemIds.map((itemId, sort) => db.prepare("INSERT INTO share_items (package_id, item_id, sort) VALUES (?, ?, ?)")
      .bind(id, itemId, sort)),
  ]);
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
       FROM share_packages p WHERE p.account_id = ? ORDER BY p.created_at DESC, p.id`,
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

export type MaintenanceResult = { checked: number; purged: number; notices: number };

/**
 * Cron Trigger body. For each account that still has cloud data:
 * active members clear old reminder marks; lapsed accounts inside the 30 day
 * grace get a 7 day and a 1 day reminder mark; accounts past grace lose every
 * R2 object, cloud item, and share package.
 */
export async function runCloudMaintenance(
  env: Env,
  now: number,
  membership: MembershipLookup,
  notifier: CloudNotifier,
  limit = 500,
): Promise<MaintenanceResult> {
  const db = env.DB;
  await db.batch([
    db.prepare("DELETE FROM share_key_failures WHERE failed_at <= ?").bind(now - SHARE_FAIL_WINDOW_SECONDS),
    db.prepare("DELETE FROM share_locks WHERE locked_until <= ?").bind(now),
  ]);
  const accounts = await db.prepare(
    `SELECT account_id FROM cloud_items WHERE deleted_at IS NULL
     UNION SELECT account_id FROM share_packages
     LIMIT ?`,
  ).bind(limit).all<{ account_id: string }>();
  const result: MaintenanceResult = { checked: 0, purged: 0, notices: 0 };
  for (const { account_id: accountId } of accounts.results) {
    result.checked += 1;
    const snapshot = await membership(accountId);
    const access = cloudAccessFrom(snapshot, now);
    if (access.state === "active") {
      await db.prepare(
        `UPDATE cloud_accounts SET notice_grace_ends_at = NULL, notice_7d_at = NULL, notice_1d_at = NULL, updated_at = ?
          WHERE account_id = ? AND notice_grace_ends_at IS NOT NULL`,
      ).bind(now, accountId).run();
      continue;
    }
    if (access.state === "none") {
      if (env.SCROLL_CLOUD) await purgeAccountObjects(env.SCROLL_CLOUD, accountId);
      else continue; // Never drop rows while their objects cannot be removed.
      await db.batch(cloudRowDeletes(db, accountId, false));
      result.purged += 1;
      continue;
    }
    const graceEndsAt = access.graceEndsAt ?? now;
    const marks = await db.prepare(
      "SELECT notice_grace_ends_at, notice_7d_at, notice_1d_at FROM cloud_accounts WHERE account_id = ?",
    ).bind(accountId).first<{ notice_grace_ends_at: number | null; notice_7d_at: number | null; notice_1d_at: number | null }>();
    const samePeriod = marks?.notice_grace_ends_at === graceEndsAt;
    let notice7 = samePeriod ? marks?.notice_7d_at ?? null : null;
    let notice1 = samePeriod ? marks?.notice_1d_at ?? null : null;
    const remaining = graceEndsAt - now;
    const due: Array<"7d" | "1d"> = [];
    if (remaining <= CLOUD_NOTICE_7D_SECONDS && notice7 === null) { notice7 = now; due.push("7d"); }
    if (remaining <= CLOUD_NOTICE_1D_SECONDS && notice1 === null) { notice1 = now; due.push("1d"); }
    if (due.length === 0 && samePeriod) continue;
    await db.prepare(
      `INSERT INTO cloud_accounts (account_id, quota_bytes, notice_grace_ends_at, notice_7d_at, notice_1d_at, updated_at)
       VALUES (?, NULL, ?, ?, ?, ?)
       ON CONFLICT(account_id) DO UPDATE SET
         notice_grace_ends_at = excluded.notice_grace_ends_at,
         notice_7d_at = excluded.notice_7d_at,
         notice_1d_at = excluded.notice_1d_at,
         updated_at = excluded.updated_at`,
    ).bind(accountId, graceEndsAt, notice7, notice1, now).run();
    for (const stage of due) {
      await notifier.notifyCloudExpiry({ accountId, email: snapshot?.email ?? "", stage, deleteAt: graceEndsAt });
      result.notices += 1;
    }
  }
  return result;
}

