// Public share doors. One share package, two ways in:
// people open /s/<slug>, type the key once, and get a signed cookie;
// AI clients send the key as ?key= or Authorization: Bearer and get JSON,
// or call the two read-only MCP tools on /mcp.

import { base64url, bearerToken, constantTimeEqual, hashSecret, hmacSha256, redactSecrets } from "./crypto";
import {
  SHARE_COOKIE_TTL_SECONDS,
  SHARE_DOWNLOAD_TOKEN_SECONDS,
  SHARE_FAIL_LIMIT,
  SHARE_FAIL_WINDOW_SECONDS,
  SHARE_LOCK_SECONDS,
  SHARE_SLUG_PATTERN,
  cloudAccessFrom,
  downloadName,
  isImage,
  isoOrNull,
  shareExpired,
  liveShareItems,
  notPurgingSql,
  normalizeShareKey,
  objectKey,
  publicApiOrigin,
  shareUrls,
  type CloudItemRow,
  type MembershipLookup,
  type SharePackageRow,
} from "./cloud-common";
import { fileResponse, zipResponse } from "./cloud";

const COOKIE_NAME = "ls_share";
const MCP_BODY_LIMIT = 64 * 1024;
const MCP_INLINE_IMAGE_BYTES = 4 * 1024 * 1024;
const MCP_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const encoder = new TextEncoder();

export type ShareHost = {
  env: Env;
  now: number;
  pepper: string;
  membership: MembershipLookup;
};

export const PUBLIC_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "Authorization, Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-max-age": "600",
  "x-robots-tag": "noindex, nofollow",
  "referrer-policy": "no-referrer",
  "cache-control": "private, no-store",
  "x-content-type-options": "nosniff",
};

const HTML_CSP = "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

function publicJson(body: unknown, status: number, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...PUBLIC_HEADERS, ...extra, "content-type": "application/json; charset=utf-8" },
  });
}

function publicHtml(html: string, status: number, extra: Record<string, string> = {}): Response {
  return new Response(html, {
    status,
    headers: { ...PUBLIC_HEADERS, ...extra, "content-type": "text/html; charset=utf-8", "content-security-policy": HTML_CSP },
  });
}

function wantsHtml(request: Request): boolean {
  return (request.headers.get("accept") ?? "").toLowerCase().includes("text/html");
}

/**
 * The single not-found answer. Unknown, expired, revoked, deleted account, and
 * past-grace shares all get exactly this, so nobody can tell them apart.
 */
function shareNotFound(request: Request): Response {
  if (wantsHtml(request)) return publicHtml(page("链接不可用", `<p class="muted">这个链接不存在或已失效。</p>`), 404);
  return publicJson({ error: "not_found" }, 404);
}

function logShare(kind: string, slug: string, secrets: Array<string | null> = []): void {
  console.warn(redactSecrets(JSON.stringify({ kind, slug: `${slug.slice(0, 6)}…` }), secrets));
}

/** Returns the share only when it may be opened right now. */
export async function loadLiveShare(host: ShareHost, slug: string): Promise<SharePackageRow | null> {
  if (!SHARE_SLUG_PATTERN.test(slug)) return null;
  const row = await host.env.DB.prepare(
    `SELECT id, account_id, slug, secret_hash, title, include_summary, expires_at, revoked_at, created_at, last_access_at, access_count
       FROM share_packages WHERE slug = ? AND ${notPurgingSql("share_packages.account_id")}`,
  ).bind(slug).first<SharePackageRow>();
  if (!row || row.revoked_at !== null) return null;
  if (shareExpired(row.expires_at, host.now)) return null;
  const access = cloudAccessFrom(await host.membership(row.account_id), host.now);
  if (access.state === "none") return null;
  // "Never" links live only while the owner is a member; dated links also run during the grace period.
  if (row.expires_at === null && access.state !== "active") return null;
  return row;
}

/** Only CF-Connecting-IP is trusted here; requests without it share one "unknown" bucket. */
function shareClientIp(request: Request): string {
  const ip = request.headers.get("CF-Connecting-IP")?.trim();
  return ip ? ip : "unknown";
}

type KeyCheck = { ok: true } | { ok: false; locked: boolean; retryAfter: number };

async function checkShareKey(host: ShareHost, request: Request, share: SharePackageRow, presented: string): Promise<KeyCheck> {
  const db = host.env.DB;
  const now = host.now;
  // Locks are per slug and IP: someone guessing from one address cannot lock everyone else out.
  const ipHash = await hashSecret(`share-ip:${shareClientIp(request)}`, host.pepper);
  const lock = await db.prepare("SELECT locked_until FROM share_locks WHERE slug = ? AND ip_hash = ? AND locked_until > ?")
    .bind(share.slug, ipHash, now).first<{ locked_until: number }>();
  if (lock) return { ok: false, locked: true, retryAfter: lock.locked_until - now };
  const normalized = normalizeShareKey(presented).slice(0, 128);
  const computed = await hashSecret(`share:${normalized}`, host.pepper);
  if (constantTimeEqual(encoder.encode(computed), encoder.encode(share.secret_hash))) {
    // A lock taken by a parallel wrong key since the check above still wins.
    const reset = await db.prepare("DELETE FROM share_locks WHERE slug = ? AND ip_hash = ? AND locked_until <= ?")
      .bind(share.slug, ipHash, now).run();
    if ((reset.meta.changes ?? 0) === 0) {
      const late = await db.prepare("SELECT locked_until FROM share_locks WHERE slug = ? AND ip_hash = ? AND locked_until > ?")
        .bind(share.slug, ipHash, now).first<{ locked_until: number }>();
      if (late) return { ok: false, locked: true, retryAfter: late.locked_until - now };
    }
    return { ok: true };
  }
  // Count and lock in one statement: parallel wrong keys each get their own count,
  // and the one that reaches the limit sets the lock in the same write.
  // On the right side of SET every column is the old value.
  const state = await db.prepare(
    `INSERT INTO share_locks (slug, ip_hash, locked_until, fail_count, window_started_at)
     VALUES (?1, ?2, CASE WHEN 1 >= ?5 THEN ?3 + ?6 ELSE 0 END, 1, ?3)
     ON CONFLICT(slug, ip_hash) DO UPDATE SET
       fail_count = CASE WHEN share_locks.window_started_at <= ?4 THEN 1 ELSE share_locks.fail_count + 1 END,
       window_started_at = CASE WHEN share_locks.window_started_at <= ?4 THEN ?3 ELSE share_locks.window_started_at END,
       locked_until = CASE
         WHEN share_locks.locked_until > ?3 THEN share_locks.locked_until
         WHEN (CASE WHEN share_locks.window_started_at <= ?4 THEN 1 ELSE share_locks.fail_count + 1 END) >= ?5 THEN ?3 + ?6
         ELSE share_locks.locked_until
       END
     RETURNING fail_count, locked_until`,
  ).bind(share.slug, ipHash, now, now - SHARE_FAIL_WINDOW_SECONDS, SHARE_FAIL_LIMIT, SHARE_LOCK_SECONDS)
    .first<{ fail_count: number; locked_until: number }>();
  const lockedUntil = Number(state?.locked_until ?? 0);
  if (lockedUntil > now) {
    logShare("share_locked", share.slug, [presented]);
    return { ok: false, locked: true, retryAfter: lockedUntil - now };
  }
  logShare("share_key_rejected", share.slug, [presented]);
  return { ok: false, locked: false, retryAfter: 0 };
}

function keyFailure(check: Extract<KeyCheck, { ok: false }>): Response {
  if (check.locked) {
    return publicJson({ error: "share_locked", retry_after_seconds: check.retryAfter }, 429, { "retry-after": String(check.retryAfter) });
  }
  return publicJson({ error: "invalid_key" }, 401);
}

type PresentedKey = { key: string; source: "query" | "bearer" };

function presentedKey(request: Request, url: URL): PresentedKey | null {
  const query = url.searchParams.get("key");
  if (query !== null && query.trim() !== "") return { key: query, source: "query" };
  const bearer = bearerToken(request);
  return bearer ? { key: bearer, source: "bearer" } : null;
}

/** "zip" for the whole package, otherwise an item id. */
type DownloadTarget = string;

async function downloadSignature(host: ShareHost, share: SharePackageRow, target: DownloadTarget, expires: number): Promise<string> {
  return base64url(await hmacSha256(
    host.pepper,
    encoder.encode(`share-download:v1:${share.slug}:${target}:${expires}:${share.id}:${share.secret_hash}`),
  ));
}

/** Short-lived token for one item (or the zip) of one share, so the long key stays out of download URLs. */
async function downloadToken(host: ShareHost, share: SharePackageRow, target: DownloadTarget, expires: number): Promise<string> {
  return `${expires}.${await downloadSignature(host, share, target, expires)}`;
}

async function validDownloadToken(host: ShareHost, share: SharePackageRow, target: DownloadTarget, token: string | null): Promise<boolean> {
  const match = token ? /^(\d{1,12})\.([A-Za-z0-9_-]{43})$/.exec(token) : null;
  if (!match) return false;
  const expires = Number(match[1]);
  if (expires <= host.now || expires > host.now + SHARE_DOWNLOAD_TOKEN_SECONDS) return false;
  const expected = await downloadSignature(host, share, target, expires);
  return constantTimeEqual(encoder.encode(expected), encoder.encode(match[2]));
}

async function cookieSignature(host: ShareHost, share: SharePackageRow, expires: number): Promise<string> {
  return base64url(await hmacSha256(host.pepper, encoder.encode(`share-cookie:v1:${share.id}:${expires}:${share.secret_hash}`)));
}

async function makeCookie(host: ShareHost, share: SharePackageRow): Promise<string> {
  const expires = host.now + SHARE_COOKIE_TTL_SECONDS;
  const value = `v1.${expires}.${await cookieSignature(host, share, expires)}`;
  return `${COOKIE_NAME}=${value}; Path=/s/${share.slug}; Max-Age=${SHARE_COOKIE_TTL_SECONDS}; HttpOnly; Secure; SameSite=Lax`;
}

async function hasValidCookie(host: ShareHost, request: Request, share: SharePackageRow): Promise<boolean> {
  const header = request.headers.get("cookie") ?? "";
  for (const part of header.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name !== COOKIE_NAME) continue;
    const match = /^v1\.(\d{1,12})\.([A-Za-z0-9_-]{43})$/.exec(rest.join("="));
    if (!match) continue;
    const expires = Number(match[1]);
    if (expires <= host.now) continue;
    const expected = await cookieSignature(host, share, expires);
    if (constantTimeEqual(encoder.encode(expected), encoder.encode(match[2]))) return true;
  }
  return false;
}

async function recordAccess(host: ShareHost, share: SharePackageRow, counted: boolean): Promise<void> {
  await host.env.DB.prepare(
    `UPDATE share_packages SET last_access_at = ?, access_count = access_count + ? WHERE id = ?`,
  ).bind(host.now, counted ? 1 : 0, share.id).run();
}

/**
 * "bearer": the client already sends the key in a header, so download URLs carry nothing.
 * "signed": the key came in the URL (or over MCP); download URLs get a 10 minute token instead of the key.
 */
export type ManifestMode = "bearer" | "signed";

export async function manifestPayload(
  host: ShareHost,
  share: SharePackageRow,
  items: CloudItemRow[],
  mode: ManifestMode,
): Promise<Record<string, unknown>> {
  const apiOrigin = publicApiOrigin(host.env);
  const { url, mcpUrl } = shareUrls(apiOrigin, share.slug);
  const expires = host.now + SHARE_DOWNLOAD_TOKEN_SECONDS;
  const signed = async (base: string, target: DownloadTarget) =>
    mode === "bearer" ? base : `${base}?t=${await downloadToken(host, share, target, expires)}`;
  const payload: Record<string, unknown> = {
    title: share.title,
    url,
    expires_at: isoOrNull(share.expires_at),
    item_count: items.length,
    items: await Promise.all(items.map(async (item) => ({
      id: item.id,
      title: item.title,
      filename: downloadName(item.title, item.content_type),
      bytes: item.bytes,
      content_type: item.content_type,
      width: item.width,
      height: item.height,
      download_url: await signed(`${url}/items/${encodeURIComponent(item.id)}`, item.id),
    }))),
    zip_url: await signed(`${url}/download.zip`, "zip"),
    how_to: mode === "bearer"
      ? `GET each download_url with the same Authorization: Bearer header. The key is never put in these URLs. MCP: ${mcpUrl}`
      : `Each download_url carries a download token valid for 10 minutes; fetch them before ${isoOrNull(expires)} or fetch the manifest again. Clients that can send headers should use Authorization: Bearer <key> instead of ?key=. MCP: ${mcpUrl}`,
  };
  if (mode === "signed") payload.download_urls_expire_at = isoOrNull(expires);
  return payload;
}

export async function handleShareDoor(request: Request, url: URL, host: ShareHost): Promise<Response> {
  const match = /^\/s\/([^/]+)(?:\/(.*))?$/.exec(url.pathname);
  const presented = presentedKey(request, url);
  const key = presented?.key ?? null;
  try {
    if (!match) return shareNotFound(request);
    const slug = match[1];
    const rest = match[2] ?? "";
    const method = request.method;
    const share = await loadLiveShare(host, slug);
    if (!share) return shareNotFound(request);
    if (rest === "" && method === "GET") return await door(request, host, share, presented);
    if (rest === "unlock" && method === "POST") return await unlock(request, host, share);
    if (rest === "manifest.json" && method === "GET") return await manifest(request, host, share, presented);
    if (rest === "download.zip" && method === "GET") return await shareZip(request, url, host, share, key);
    const item = /^items\/([^/]+)$/.exec(rest);
    if (item && method === "GET") return await shareItem(request, url, host, share, key, decodeURIComponent(item[1]));
    return shareNotFound(request);
  } catch (error) {
    console.error(redactSecrets(JSON.stringify({ kind: "share_error", error: String(error) }), [key]));
    return publicJson({ error: "server_error" }, 500);
  }
}

const KEY_HINT = "Send Authorization: Bearer <key>. Clients that can only open URLs may add ?key=<key>.";

async function manifest(request: Request, host: ShareHost, share: SharePackageRow, presented: PresentedKey | null): Promise<Response> {
  if (!presented) return publicJson({ error: "share_key_required", hint: KEY_HINT }, 401);
  const check = await checkShareKey(host, request, share, presented.key);
  if (!check.ok) return keyFailure(check);
  await recordAccess(host, share, true);
  const mode: ManifestMode = presented.source === "bearer" ? "bearer" : "signed";
  return publicJson(await manifestPayload(host, share, await liveShareItems(host.env.DB, share.id), mode), 200);
}

async function door(request: Request, host: ShareHost, share: SharePackageRow, presented: PresentedKey | null): Promise<Response> {
  // Same link: a key means data (AI), no key from a browser means the page (people).
  if (presented) return await manifest(request, host, share, presented);
  if (!wantsHtml(request)) return publicJson({ error: "share_key_required", hint: KEY_HINT }, 401);
  if (await hasValidCookie(host, request, share)) {
    await recordAccess(host, share, false);
    return publicHtml(unlockedPage(share, await liveShareItems(host.env.DB, share.id)), 200);
  }
  return publicHtml(lockedPage(share.slug, null), 200);
}

async function readSmallText(request: Request, limit: number): Promise<string | null> {
  const declared = request.headers.get("content-length");
  if (declared !== null && Number(declared) > limit) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      try { await reader.cancel(); } catch { /* discarded */ }
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(bytes);
}

async function unlock(request: Request, host: ShareHost, share: SharePackageRow): Promise<Response> {
  const text = await readSmallText(request, 4096);
  const key = text === null ? "" : new URLSearchParams(text).get("key") ?? "";
  if (!key.trim()) return publicHtml(lockedPage(share.slug, "请输入提取码。"), 400);
  const check = await checkShareKey(host, request, share, key);
  if (!check.ok) {
    if (check.locked) {
      return publicHtml(lockedPage(share.slug, `尝试次数太多，请 ${Math.ceil(check.retryAfter / 60)} 分钟后再试。`), 429,
        { "retry-after": String(check.retryAfter) });
    }
    return publicHtml(lockedPage(share.slug, "提取码不对，请再核对一下。"), 401);
  }
  await recordAccess(host, share, true);
  return new Response(null, {
    status: 303,
    headers: { ...PUBLIC_HEADERS, location: `/s/${share.slug}`, "set-cookie": await makeCookie(host, share) },
  });
}

/** Key (query or Bearer), a download token from a manifest, or the unlock cookie. */
async function authorizeRead(
  request: Request,
  url: URL,
  host: ShareHost,
  share: SharePackageRow,
  key: string | null,
  target: DownloadTarget,
): Promise<Response | null> {
  if (key) {
    const check = await checkShareKey(host, request, share, key);
    return check.ok ? null : keyFailure(check);
  }
  if (await validDownloadToken(host, share, target, url.searchParams.get("t"))) return null;
  if (await hasValidCookie(host, request, share)) return null;
  return publicJson({ error: "share_key_required", hint: KEY_HINT }, 401);
}

async function shareItem(
  request: Request,
  url: URL,
  host: ShareHost,
  share: SharePackageRow,
  key: string | null,
  itemId: string,
): Promise<Response> {
  const denied = await authorizeRead(request, url, host, share, key, itemId);
  if (denied) return denied;
  const item = (await liveShareItems(host.env.DB, share.id)).find((row) => row.id === itemId);
  const bucket = host.env.SCROLL_CLOUD;
  if (!item || !bucket) return shareNotFound(request);
  const object = await bucket.get(objectKey(item.account_id, item.id, "original"));
  if (!object) return shareNotFound(request);
  await recordAccess(host, share, false);
  const inline = url.searchParams.get("inline") === "1" && isImage(item.content_type);
  return fileResponse(object, item, inline ? "inline" : "attachment", PUBLIC_HEADERS);
}

async function shareZip(request: Request, url: URL, host: ShareHost, share: SharePackageRow, key: string | null): Promise<Response> {
  const denied = await authorizeRead(request, url, host, share, key, "zip");
  if (denied) return denied;
  const bucket = host.env.SCROLL_CLOUD;
  if (!bucket) return shareNotFound(request);
  await recordAccess(host, share, false);
  const name = `${share.title.replace(/[\\/:*?"<>|]/g, "_").slice(0, 80) || "share"}.zip`;
  const outcome = await zipResponse(bucket, await liveShareItems(host.env.DB, share.id), name, PUBLIC_HEADERS, host.now);
  if (outcome === "too_large") return publicJson({ error: "share_zip_too_large" }, 413);
  if (outcome === "all_missing") return publicJson({ error: "share_files_missing" }, 502);
  return outcome;
}

// ---------- HTML ----------

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char);
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)} · 卷轴PDF</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#faf6f1;color:#3d3431;font:16px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans GB","Microsoft YaHei",system-ui,sans-serif}
main{max-width:720px;margin:0 auto;padding:32px 20px 48px}
h1{font-size:22px;margin:0 0 4px;word-break:break-word}
.muted{color:#8a7b76;font-size:14px}
.card{background:#fff;border:1px solid #f6e3dc;border-radius:16px;padding:20px;margin-top:20px}
form{display:flex;gap:10px;flex-wrap:wrap}
input{flex:1 1 220px;font:inherit;padding:12px 14px;border:1px solid #e9a99b;border-radius:12px;background:#faf6f1;letter-spacing:1px}
button,.btn{font:inherit;border:0;border-radius:12px;padding:12px 18px;background:#e9a99b;color:#fff;text-decoration:none;display:inline-block;text-align:center}
.btn.soft{background:#f6e3dc;color:#3d3431}
.error{color:#b4574a;margin:10px 0 0}
ul{list-style:none;padding:0;margin:0}
li{background:#fff;border:1px solid #f6e3dc;border-radius:16px;padding:12px;margin-top:14px}
li img{display:block;width:100%;max-height:360px;object-fit:cover;object-position:top;border-radius:10px;background:#f6e3dc}
.pdf{display:flex;align-items:center;justify-content:center;height:120px;border-radius:10px;background:#f6e3dc;font-weight:600;color:#b4574a}
.row{display:flex;justify-content:space-between;align-items:center;gap:10px;margin-top:10px}
.name{word-break:break-all;font-size:14px}
.all{margin-top:24px;display:block}
</style></head><body><main>${body}</main></body></html>`;
}

/** Before the key: nothing about the share itself, only a generic line and the brand. */
const LOCKED_TITLE = "有人给你分享了长截图";

function lockedPage(slug: string, error: string | null): string {
  return page(LOCKED_TITLE, `<p class="muted">卷轴PDF</p><h1>${LOCKED_TITLE}</h1>
<div class="card">
<form method="post" action="/s/${slug}/unlock">
<input name="key" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="输入提取码" aria-label="提取码" required>
<button type="submit">打开</button>
</form>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
</div>
<p class="muted">AI 或脚本：请求时带请求头 Authorization: Bearer 提取码，即可拿到 JSON 清单；只能打开网址时，再在链接后加 ?key=提取码。</p>`);
}

function unlockedPage(share: SharePackageRow, items: CloudItemRow[]): string {
  const base = `/s/${share.slug}`;
  const list = items.map((item) => {
    const href = `${base}/items/${encodeURIComponent(item.id)}`;
    const preview = isImage(item.content_type)
      ? `<img src="${href}?inline=1" alt="${escapeHtml(item.title)}" loading="lazy">`
      : `<div class="pdf">PDF</div>`;
    return `<li>${preview}<div class="row"><span class="name">${escapeHtml(item.title)} · ${formatBytes(item.bytes)}</span>
<a class="btn soft" href="${href}" download="${escapeHtml(downloadName(item.title, item.content_type))}">下载原图</a></div></li>`;
  }).join("\n");
  const empty = items.length === 0 ? `<p class="muted">分享的文件已被删除。</p>` : "";
  return page(share.title, `<h1>${escapeHtml(share.title)}</h1>
<p class="muted">${items.length} 个文件</p>
${empty}<ul>${list}</ul>
${items.length > 0 ? `<a class="btn all" href="${base}/download.zip">全部下载（zip）</a>` : ""}`);
}

// ---------- MCP (Streamable HTTP, stateless) ----------

type JsonRpcRequest = { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };

const MCP_TOOLS = [
  {
    name: "get_share_manifest",
    title: "Read a Living Scroll share",
    description: "List the files in a private Living Scroll share link. Needs the link (or its slug) and the share key.",
    inputSchema: {
      type: "object",
      properties: {
        url_or_slug: { type: "string", description: "The share link https://.../s/<slug> or just the slug." },
        key: { type: "string", description: "The share key (提取码)." },
      },
      required: ["url_or_slug", "key"],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "get_share_item",
    title: "Fetch one file from a Living Scroll share",
    description: "Fetch one file from a share. Images up to 4 MB come back as image content; larger files and PDFs come back as a download_url.",
    inputSchema: {
      type: "object",
      properties: {
        url_or_slug: { type: "string", description: "The share link or its slug." },
        key: { type: "string", description: "The share key (提取码)." },
        item_id: { type: "string", description: "An item id from get_share_manifest." },
      },
      required: ["url_or_slug", "key", "item_id"],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
];

function rpcResult(id: unknown, result: unknown): Response {
  return publicJson({ jsonrpc: "2.0", id, result }, 200);
}

function rpcError(id: unknown, code: number, message: string, status = 200): Response {
  return publicJson({ jsonrpc: "2.0", id: id ?? null, error: { code, message } }, status);
}

function toolError(id: unknown, message: string): Response {
  return rpcResult(id, { content: [{ type: "text", text: message }], isError: true });
}

function slugFrom(value: string): { slug: string; key: string | null } {
  const trimmed = value.trim();
  const fromPath = /\/s\/([a-z2-7]{26})(?:[/?#]|$)/i.exec(trimmed);
  let key: string | null = null;
  try { key = new URL(trimmed).searchParams.get("key"); } catch { /* bare slug */ }
  return { slug: (fromPath?.[1] ?? trimmed).toLowerCase(), key };
}

function base64Of(bytes: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

export async function handleMcp(request: Request, host: ShareHost): Promise<Response> {
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers: { ...PUBLIC_HEADERS, allow: "POST, OPTIONS" } });
  }
  const text = await readSmallText(request, MCP_BODY_LIMIT);
  if (text === null) return rpcError(null, -32600, "Request too large", 413);
  let message: unknown;
  try { message = JSON.parse(text); } catch { return rpcError(null, -32700, "Parse error", 400); }
  if (Array.isArray(message)) return rpcError(null, -32600, "Batch requests are not supported", 400);
  const rpc = (message && typeof message === "object" ? message : {}) as JsonRpcRequest;
  const validId = typeof rpc.id === "string" || (typeof rpc.id === "number" && Number.isFinite(rpc.id));
  // An id of the wrong type is not echoed back; JSON-RPC answers such errors with id null.
  if (rpc.jsonrpc !== "2.0" || typeof rpc.method !== "string") return rpcError(validId ? rpc.id : null, -32600, "Invalid request", 400);
  // After initialize, MCP clients send the negotiated version in this header on every
  // request and notification. An unknown one is refused before notifications are let through.
  const versionHeader = request.headers.get("mcp-protocol-version");
  if (versionHeader !== null && !MCP_PROTOCOL_VERSIONS.includes(versionHeader.trim())) {
    return rpcError(validId ? rpc.id : null, -32600, `Unsupported MCP-Protocol-Version. Supported: ${MCP_PROTOCOL_VERSIONS.join(", ")}`, 400);
  }
  // Notifications (no id) get 202 with no body. MCP requests need a string or number id, never null.
  if (rpc.id === undefined && rpc.method.startsWith("notifications/")) return new Response(null, { status: 202, headers: PUBLIC_HEADERS });
  if (!validId) return rpcError(null, -32600, "Invalid request: id must be a string or a number", 400);
  const params = (rpc.params && typeof rpc.params === "object" ? rpc.params : {}) as Record<string, unknown>;
  let secret: string | null = null;
  try {
    switch (rpc.method) {
      case "initialize": {
        if (typeof params.protocolVersion !== "string" || params.protocolVersion.trim() === "") {
          return rpcError(rpc.id, -32602, "Invalid params: protocolVersion (string) is required");
        }
        // An unsupported version gets the latest one we support; the client decides whether to go on.
        const asked = params.protocolVersion;
        return rpcResult(rpc.id, {
          protocolVersion: MCP_PROTOCOL_VERSIONS.includes(asked) ? asked : MCP_PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "living-scroll-share", title: "卷轴PDF 私密分享", version: "1.0.0" },
          instructions: "Read-only access to Living Scroll private share links. Call get_share_manifest first, then get_share_item for each file.",
        });
      }
      case "ping":
        return rpcResult(rpc.id, {});
      case "tools/list":
        return rpcResult(rpc.id, { tools: MCP_TOOLS });
      case "tools/call": {
        const name = params.name;
        const args = (params.arguments && typeof params.arguments === "object" ? params.arguments : {}) as Record<string, unknown>;
        if (name !== "get_share_manifest" && name !== "get_share_item") return rpcError(rpc.id, -32602, "Unknown tool");
        const target = typeof args.url_or_slug === "string" ? slugFrom(args.url_or_slug) : null;
        secret = typeof args.key === "string" && args.key.trim() ? args.key : target?.key ?? null;
        if (!target || !secret) return toolError(rpc.id, "url_or_slug and key are required.");
        const share = await loadLiveShare(host, target.slug);
        if (!share) return toolError(rpc.id, "This share link does not exist or is no longer available.");
        const check = await checkShareKey(host, request, share, secret);
        if (!check.ok) {
          return toolError(rpc.id, check.locked
            ? `Too many wrong keys from this address. This link is locked for it; try again in ${check.retryAfter} seconds.`
            : "The key is wrong.");
        }
        const items = await liveShareItems(host.env.DB, share.id);
        // The key arrived in the request body; download URLs get short tokens, never the key.
        const manifestBody = await manifestPayload(host, share, items, "signed");
        if (name === "get_share_manifest") {
          await recordAccess(host, share, true);
          return rpcResult(rpc.id, { content: [{ type: "text", text: JSON.stringify(manifestBody, null, 2) }], structuredContent: manifestBody });
        }
        const itemId = typeof args.item_id === "string" ? args.item_id : "";
        const index = items.findIndex((item) => item.id === itemId);
        if (index < 0) return toolError(rpc.id, "No item with that item_id in this share.");
        const item = items[index];
        const described = (manifestBody.items as Array<Record<string, unknown>>)[index];
        await recordAccess(host, share, false);
        const bucket = host.env.SCROLL_CLOUD;
        if (!isImage(item.content_type) || item.bytes > MCP_INLINE_IMAGE_BYTES || !bucket) {
          return rpcResult(rpc.id, {
            content: [{ type: "text", text: JSON.stringify({ ...described, note: "Download the file from download_url." }, null, 2) }],
            structuredContent: described,
          });
        }
        const object = await bucket.get(objectKey(item.account_id, item.id, "original"));
        if (!object) return toolError(rpc.id, "This file is no longer available.");
        const bytes = new Uint8Array(await object.arrayBuffer());
        return rpcResult(rpc.id, {
          content: [
            { type: "text", text: `${item.title} (${item.content_type}, ${item.bytes} bytes, ${item.width ?? "?"}x${item.height ?? "?"})` },
            { type: "image", data: base64Of(bytes), mimeType: item.content_type },
          ],
        });
      }
      default:
        return rpcError(rpc.id, -32601, "Method not found");
    }
  } catch (error) {
    console.error(redactSecrets(JSON.stringify({ kind: "mcp_error", error: String(error) }), [secret]));
    return rpcError(rpc.id, -32603, "Internal error");
  }
}
