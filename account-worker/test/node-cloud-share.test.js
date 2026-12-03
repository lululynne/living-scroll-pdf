import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleRequest, runScheduled } from "../src/index.ts";
import { FakeEmailSender } from "../src/email.ts";
import { FakePaddleClient } from "../src/paddle.ts";
import { crc32 } from "../src/zip.ts";
import { redactSecrets } from "../src/crypto.ts";

// ---- Workers runtime pieces that Node does not have ----

if (typeof globalThis.FixedLengthStream === "undefined") {
  globalThis.FixedLengthStream = class FixedLengthStream extends TransformStream {
    constructor(expected) {
      let seen = 0;
      super({
        transform(chunk, controller) {
          seen += chunk.byteLength;
          if (seen > expected) throw new Error("FixedLengthStream: too long");
          controller.enqueue(chunk);
        },
        flush() {
          if (seen !== expected) throw new Error("FixedLengthStream: too short");
        },
      });
    }
  };
}

if (typeof crypto.DigestStream === "undefined") {
  crypto.DigestStream = class DigestStream extends WritableStream {
    constructor() {
      const hash = createHash("sha256");
      let resolve;
      const digest = new Promise((done) => { resolve = done; });
      super({
        write(chunk) { hash.update(chunk); },
        close() { resolve(new Uint8Array(hash.digest()).buffer); },
      });
      this.digest = digest;
    }
  };
}

class Prepared {
  constructor(db, sql, values = []) { this.db = db; this.sql = sql; this.values = values; }
  bind(...values) { return new Prepared(this.db, this.sql, values); }
  run() {
    const result = this.db.prepare(this.sql).run(...this.values);
    return { success: true, meta: { changes: Number(result.changes) } };
  }
  first() { return this.db.prepare(this.sql).get(...this.values) ?? null; }
  all() { return { results: this.db.prepare(this.sql).all(...this.values), success: true, meta: { changes: 0 } }; }
}

class LocalD1 {
  constructor() { this.db = new DatabaseSync(":memory:"); }
  prepare(sql) { return new Prepared(this.db, sql); }
  exec(sql) { this.db.exec(sql); return { count: 0, duration: 0 }; }
  batch(statements) {
    this.db.exec("BEGIN");
    try {
      const results = statements.map((statement) => statement.run());
      this.db.exec("COMMIT");
      return results;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}

class FakeR2 {
  constructor() { this.objects = new Map(); this.failGet = null; this.failList = null; }
  async put(key, value, options = {}) {
    const bytes = new Uint8Array(await new Response(value).arrayBuffer());
    this.objects.set(key, { bytes, httpMetadata: options.httpMetadata ?? {} });
    return { key, size: bytes.length };
  }
  async get(key) {
    if (this.failGet) throw this.failGet;
    const object = this.objects.get(key);
    if (!object) return null;
    return {
      key,
      size: object.bytes.length,
      httpMetadata: object.httpMetadata,
      get body() { return new Response(object.bytes.slice()).body; },
      async arrayBuffer() { return object.bytes.slice().buffer; },
    };
  }
  async delete(keys) { for (const key of [].concat(keys)) this.objects.delete(key); }
  async list({ prefix = "", cursor, limit = 1000 } = {}) {
    if (this.failList) throw this.failList;
    const keys = [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort();
    const start = cursor ? Number(cursor) : 0;
    const page = keys.slice(start, start + limit);
    const truncated = start + limit < keys.length;
    return { objects: page.map((key) => ({ key, size: this.objects.get(key).bytes.length })), truncated, cursor: truncated ? String(start + limit) : undefined };
  }
  keysFor(accountId) { return [...this.objects.keys()].filter((key) => key.startsWith(`u/${accountId}/`)); }
}

const r2 = new FakeR2();
const env = {
  DB: new LocalD1(),
  SCROLL_CLOUD: r2,
  SESSION_PEPPER: "test-session-pepper",
  PADDLE_WEBHOOK_SECRET: "test-paddle-secret",
  PADDLE_API_KEY: "test-paddle-api-key",
  PADDLE_API_BASE: "https://sandbox-api.paddle.com",
  PADDLE_MONTHLY_PRICE_ID: "pri_test_monthly",
  PADDLE_YEARLY_PRICE_ID: "pri_test_yearly",
  WEB_ORIGIN: "https://scroll.mymomentsmaker.com",
  EMAIL_FROM: "no-reply@example.invalid",
  AUTH_REQUEST_LIMIT: "50",
  AUTH_REQUEST_WINDOW_SECONDS: "900",
  APPLE_BUNDLE_ID: "io.github.lululynne.livingscrollpdf.ios",
  APPLE_ENVIRONMENTS: "Sandbox,Production",
};
const API = "https://api.scroll.mymomentsmaker.com";
const DAY = 86400;
const START = Math.floor(Date.parse("2026-12-04T02:00:00.000Z") / 1000);
const emailSender = new FakeEmailSender();
const paddle = new FakePaddleClient();
let now = START;

const migrations = readdirSync(new URL("../migrations", import.meta.url))
  .filter((name) => name.endsWith(".sql")).sort()
  .map((name) => readFileSync(new URL(`../migrations/${name}`, import.meta.url), "utf8"));
env.DB.exec(migrations.join("\n"));

const TABLES = [
  "share_locks", "share_key_failures", "share_items", "share_packages", "cloud_items", "cloud_accounts",
  "apple_notifications", "deleted_apple_transactions", "entitlements", "deleted_paddle_subscriptions",
  "reconcile_events", "usage_events", "usage_daily", "checkout_tickets", "subscriptions", "webhook_logs",
  "webhook_events", "sessions", "auth_codes", "rate_limits", "accounts",
];

beforeEach(() => {
  env.DB.batch(TABLES.map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
  r2.objects.clear();
  r2.failGet = null;
  r2.failList = null;
  emailSender.messages.splice(0);
  now = START;
});

afterEach(() => { vi.restoreAllMocks(); });

function request(path, init = {}, token) {
  const headers = new Headers(init.headers);
  if (init.body && typeof init.body === "string" && !headers.has("content-type")) headers.set("content-type", "application/json");
  if (token) headers.set("Authorization", `Bearer ${token}`);
  const url = path.startsWith("http") ? path : `${API}${path}`;
  return new Request(url, { ...init, headers });
}

function call(path, init = {}, token, services = {}) {
  return handleRequest(request(path, init, token), env, () => now, { emailSender, paddleClient: paddle, ...services });
}

async function login(email) {
  expect((await call("/auth/request-code", { method: "POST", body: JSON.stringify({ email }) })).status).toBe(200);
  const code = emailSender.messages.at(-1).code;
  const verified = await call("/auth/verify", { method: "POST", body: JSON.stringify({ email, code }) });
  expect(verified.status).toBe(200);
  const body = await verified.json();
  return { token: body.session_token, accountId: body.me.account_id };
}

function makeDesktopMember(accountId, until = now + 30 * DAY) {
  env.DB.prepare("UPDATE accounts SET plan = 'member', member_until = ? WHERE id = ?")
    .bind(new Date(until * 1000).toISOString(), accountId).run();
}

async function member(email = "member@example.com", until) {
  const session = await login(email);
  makeDesktopMember(session.accountId, until);
  return session;
}

function png(width = 640, height = 4000, total = 64) {
  const bytes = new Uint8Array(Math.max(total, 33));
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  for (let i = 33; i < bytes.length; i += 1) bytes[i] = i & 0xff;
  return bytes;
}

function jpeg(width = 1170, height = 9000) {
  const bytes = new Uint8Array([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
    0xff, 0xd9,
  ]);
  return bytes;
}

function pdf() { return new TextEncoder().encode("%PDF-1.4\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n"); }

function upload(token, bytes, title = "shot.png", headers = {}) {
  return call(`/cloud/items?title=${encodeURIComponent(title)}`, {
    method: "POST",
    body: bytes,
    headers: { "content-type": "application/octet-stream", "content-length": String(bytes.length), ...headers },
  }, token);
}

async function uploaded(token, bytes = png(), title = "shot.png") {
  const response = await upload(token, bytes, title);
  expect(response.status).toBe(201);
  return (await response.json()).item;
}

async function share(token, itemIds, extra = {}) {
  const response = await call("/cloud/shares", { method: "POST", body: JSON.stringify({ item_ids: itemIds, ...extra }) }, token);
  expect(response.status).toBe(201);
  return response.json();
}

function setQuota(accountId, quota) {
  env.DB.prepare("INSERT INTO cloud_accounts (account_id, quota_bytes, updated_at) VALUES (?, ?, ?)").bind(accountId, quota, now).run();
}

function readZip(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocd = bytes.length - 22;
  expect(view.getUint32(eocd, true)).toBe(0x06054b50);
  const count = view.getUint16(eocd + 10, true);
  let central = view.getUint32(eocd + 16, true);
  const entries = [];
  for (let i = 0; i < count; i += 1) {
    expect(view.getUint32(central, true)).toBe(0x02014b50);
    const nameLength = view.getUint16(central + 28, true);
    const offset = view.getUint32(central + 42, true);
    const crc = view.getUint32(central + 16, true);
    const size = view.getUint32(central + 24, true);
    const name = new TextDecoder().decode(bytes.subarray(central + 46, central + 46 + nameLength));
    expect(view.getUint32(offset, true)).toBe(0x04034b50);
    const localName = view.getUint16(offset + 26, true);
    const data = bytes.subarray(offset + 30 + localName, offset + 30 + localName + size);
    expect(crc32(data)).toBe(crc);
    entries.push({ name, data });
    central += 46 + nameLength;
  }
  return entries;
}

describe("cloud space", () => {
  it("returns 401 without a session and 403 for an account that was never a member", async () => {
    expect((await call("/cloud/items")).status).toBe(401);
    const free = await login("free@example.com");
    for (const [path, init] of [["/cloud/items", {}], ["/cloud/usage", {}], ["/cloud/export", {}], ["/cloud/shares", {}]]) {
      const response = await call(path, init, free.token);
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "cloud_membership_required" });
    }
    const response = await upload(free.token, png());
    expect(response.status).toBe(403);
    expect(r2.objects.size).toBe(0);
  });

  it("counts an iOS Apple membership the same way /me does", async () => {
    const ios = await login("ios@example.com");
    env.DB.prepare(
      `INSERT INTO entitlements (account_id, platform, environment, source, plan, member_until, updated_at)
       VALUES (?, 'ios', 'Production', 'apple', 'member', ?, ?)`,
    ).bind(ios.accountId, new Date((now + 10 * DAY) * 1000).toISOString(), now).run();
    const usage = await call("/cloud/usage", {}, ios.token);
    expect(usage.status).toBe(200);
    expect((await usage.json()).state).toBe("active");
  });

  it("uploads, sniffs type and size, lists, downloads, and deletes", async () => {
    const { token, accountId } = await member();
    const image = png(750, 12000, 500);
    const item = await uploaded(token, image, "长截图 1");
    expect(item).toMatchObject({ title: "长截图 1", bytes: 500, content_type: "image/png", width: 750, height: 12000 });
    expect(item.sha256).toBe(createHash("sha256").update(image).digest("hex"));
    expect(r2.objects.get(`u/${accountId}/${item.id}/original`).bytes).toEqual(image);
    const jpg = await uploaded(token, jpeg(1170, 9000), "photo.jpg");
    expect(jpg).toMatchObject({ content_type: "image/jpeg", width: 1170, height: 9000 });
    const doc = await uploaded(token, pdf(), "report");
    expect(doc).toMatchObject({ content_type: "application/pdf", width: null, height: null });

    const list = await (await call("/cloud/items", {}, token)).json();
    expect(list.items.map((row) => row.id).sort()).toEqual([item.id, jpg.id, doc.id].sort());
    expect(list.usage).toMatchObject({ used_bytes: 500 + jpeg().length + pdf().length, quota_bytes: 100 * 1024 * 1024, state: "active", max_file_bytes: 30 * 1024 * 1024 });

    const download = await call(`/cloud/items/${item.id}/download`, {}, token);
    expect(download.status).toBe(200);
    expect(download.headers.get("content-type")).toBe("image/png");
    expect(download.headers.get("content-disposition")).toContain("filename*=UTF-8''%E9%95%BF%E6%88%AA%E5%9B%BE%201.png");
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(image);

    const other = await member("other@example.com");
    expect((await call(`/cloud/items/${item.id}/download`, {}, other.token)).status).toBe(404);
    expect((await call(`/cloud/items/${item.id}`, { method: "DELETE" }, other.token)).status).toBe(404);

    const deleted = await call(`/cloud/items/${item.id}`, { method: "DELETE" }, token);
    expect(deleted.status).toBe(200);
    expect((await deleted.json()).usage.used_bytes).toBe(jpeg().length + pdf().length);
    expect(r2.objects.has(`u/${accountId}/${item.id}/original`)).toBe(false);
    expect((await call(`/cloud/items/${item.id}/download`, {}, token)).status).toBe(404);
  });

  it("rejects by magic number, not by Content-Type", async () => {
    const { token } = await member();
    const gif = new TextEncoder().encode("GIF89a........................");
    const response = await upload(token, gif, "fake.png", { "content-type": "image/png" });
    expect(response.status).toBe(415);
    expect((await response.json()).error).toBe("cloud_unsupported_type");
    const html = new TextEncoder().encode("<html><script>alert(1)</script></html>");
    expect((await upload(token, html, "x.pdf", { "content-type": "application/pdf" })).status).toBe(415);
    // Real PNG bytes declared as text still pass, because the bytes decide.
    expect((await upload(token, png(), "ok", { "content-type": "text/plain" })).status).toBe(201);
    expect(r2.objects.size).toBe(1);
  });

  it("enforces the 30 MiB file limit, Content-Length, and the declared length", async () => {
    const { token } = await member();
    const tooBig = await upload(token, png(), "big", { "content-length": String(30 * 1024 * 1024 + 1) });
    expect(tooBig.status).toBe(413);
    expect((await tooBig.json()).error).toBe("cloud_file_too_large");
    const noLength = await call("/cloud/items?title=x", { method: "POST", body: png() }, token);
    expect(noLength.status).toBe(411);
    const longer = await upload(token, png(10, 10, 100), "lie", { "content-length": "60" });
    expect(longer.status).toBe(400);
    expect(r2.objects.size).toBe(0);
  });

  it("accepts an upload that fills the quota exactly and refuses one byte more", async () => {
    const { token, accountId } = await member();
    setQuota(accountId, 1000);
    await uploaded(token, png(1, 1, 600));
    const exact = await upload(token, png(1, 1, 400));
    expect(exact.status).toBe(201);
    expect((await exact.json()).usage).toMatchObject({ used_bytes: 1000, quota_bytes: 1000, remaining_bytes: 0 });
    const over = await upload(token, new Uint8Array([0xff, 0xd8, 0xff]).slice(0, 1));
    expect(over.status).toBe(413);
    expect(await over.json()).toEqual({ error: "cloud_quota_exceeded", used_bytes: 1000, quota_bytes: 1000, needed_bytes: 1 });

    // One byte over from an empty account.
    env.DB.prepare("DELETE FROM cloud_items").run();
    r2.objects.clear();
    const oneOver = await upload(token, png(1, 1, 1001));
    expect(oneOver.status).toBe(413);
    expect((await oneOver.json()).error).toBe("cloud_quota_exceeded");
    expect((await upload(token, png(1, 1, 1000))).status).toBe(201);
  });

  it("books the real bytes after writing, so parallel uploads cannot overrun the quota", async () => {
    const { token, accountId } = await member();
    setQuota(accountId, 1000);
    const [first, second] = await Promise.all([upload(token, png(1, 1, 700)), upload(token, png(1, 1, 700))]);
    expect([first.status, second.status].sort()).toEqual([201, 413]);
    expect(r2.keysFor(accountId)).toHaveLength(1);
    expect((await (await call("/cloud/usage", {}, token)).json()).used_bytes).toBe(700);
  });

  it("exports every live item as a valid zip", async () => {
    const { token } = await member();
    const a = png(2, 2, 300);
    const b = pdf();
    await uploaded(token, a, "same");
    await uploaded(token, b, "same");
    await uploaded(token, png(3, 3, 120), "same.png");
    const response = await call("/cloud/export", {}, token);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/zip");
    const entries = readZip(new Uint8Array(await response.arrayBuffer()));
    expect(entries.map((entry) => entry.name).sort()).toEqual(["same (2).png", "same.pdf", "same.png"].sort());
    expect(entries.find((entry) => entry.name.endsWith(".pdf")).data).toEqual(b);
  });

  it("goes read-only for 30 days after membership ends", async () => {
    const { token, accountId } = await member("lapse@example.com", now + DAY);
    const item = await uploaded(token);
    const dated = await share(token, [item.id], { expires_in: "30d" });
    const forever = await share(token, [item.id], { expires_in: "never" });
    now += 2 * DAY;
    const usage = await (await call("/cloud/usage", {}, token)).json();
    expect(usage.state).toBe("read_only");
    expect(usage.grace_ends_at).toBe(new Date((START + DAY + 30 * DAY) * 1000).toISOString());
    expect((await call("/cloud/items", {}, token)).status).toBe(200);
    expect((await call(`/cloud/items/${item.id}/download`, {}, token)).status).toBe(200);
    expect((await call("/cloud/export", {}, token)).status).toBe(200);
    const blockedUpload = await upload(token, png());
    expect(blockedUpload.status).toBe(403);
    expect((await blockedUpload.json()).error).toBe("cloud_read_only");
    const blockedShare = await call("/cloud/shares", { method: "POST", body: JSON.stringify({ item_ids: [item.id] }) }, token);
    expect(blockedShare.status).toBe(403);
    expect((await blockedShare.json()).error).toBe("cloud_read_only");
    // Dated links keep working in the grace period; "never" links need an active member.
    expect((await call(`/s/${dated.share.slug}/manifest.json?key=${dated.key}`)).status).toBe(200);
    expect((await call(`/s/${forever.share.slug}/manifest.json?key=${forever.key}`)).status).toBe(404);
    const shares = await (await call("/cloud/shares", {}, token)).json();
    expect(shares.shares.find((row) => row.id === forever.share.id).status).toBe("suspended");
    expect(r2.keysFor(accountId)).toHaveLength(1);
    // Deleting is still allowed so space can be freed.
    expect((await call(`/cloud/items/${item.id}`, { method: "DELETE" }, token)).status).toBe(200);
  });

  it("marks 7 day and 1 day reminders, then deletes everything after the grace period", async () => {
    const until = START + DAY;
    const lapsed = await member("gone@example.com", until);
    const item = await uploaded(lapsed.token);
    const link = await share(lapsed.token, [item.id], { expires_in: "30d" });
    const staying = await member("stay@example.com", START + 365 * DAY);
    const kept = await uploaded(staying.token);
    const notices = [];
    const notifier = { async notifyCloudExpiry(notice) { notices.push(notice); } };
    const graceEnds = until + 30 * DAY;
    const marks = () => env.DB.prepare("SELECT notice_7d_at, notice_1d_at, notice_grace_ends_at FROM cloud_accounts WHERE account_id = ?")
      .bind(lapsed.accountId).first();

    now = graceEnds - 8 * DAY;
    await runScheduled(env, now, { cloudNotifier: notifier });
    expect(notices).toHaveLength(0);

    now = graceEnds - 7 * DAY;
    await runScheduled(env, now, { cloudNotifier: notifier });
    expect(notices).toEqual([{ accountId: lapsed.accountId, email: "gone@example.com", stage: "7d", deleteAt: graceEnds }]);
    expect(marks()).toMatchObject({ notice_7d_at: now, notice_1d_at: null, notice_grace_ends_at: graceEnds });
    await runScheduled(env, now + 60, { cloudNotifier: notifier });
    expect(notices).toHaveLength(1);
    // Still inside the grace period, the dated link works.
    expect((await call(`/s/${link.share.slug}/manifest.json?key=${link.key}`)).status).toBe(200);

    now = graceEnds - DAY + 1;
    await runScheduled(env, now, { cloudNotifier: notifier });
    expect(notices.map((notice) => notice.stage)).toEqual(["7d", "1d"]);
    expect(marks().notice_1d_at).toBe(now);

    now = graceEnds;
    const result = await runScheduled(env, now, { cloudNotifier: notifier });
    expect(result.purged).toBe(1);
    expect(r2.keysFor(lapsed.accountId)).toHaveLength(0);
    expect(env.DB.prepare("SELECT COUNT(*) AS n FROM cloud_items WHERE account_id = ?").bind(lapsed.accountId).first().n).toBe(0);
    expect(env.DB.prepare("SELECT COUNT(*) AS n FROM share_packages WHERE account_id = ?").bind(lapsed.accountId).first().n).toBe(0);
    expect(env.DB.prepare("SELECT COUNT(*) AS n FROM share_items").first().n).toBe(0);
    expect((await call(`/s/${link.share.slug}/manifest.json?key=${link.key}`)).status).toBe(404);
    expect((await call("/cloud/items", {}, lapsed.token)).status).toBe(403);
    // The active member is untouched.
    expect(r2.keysFor(staying.accountId)).toEqual([`u/${staying.accountId}/${kept.id}/original`]);
  });

  it("deletes R2 objects, cloud items, and share packages with the account", async () => {
    const { token, accountId } = await member("bye@example.com");
    const item = await uploaded(token);
    await uploaded(token, pdf(), "doc");
    const link = await share(token, [item.id]);
    await call(`/s/${link.share.slug}/manifest.json?key=wrong-key-1`);
    setQuota(accountId, 5000);
    r2.objects.set("u/someone-else/x/original", { bytes: new Uint8Array([1]), httpMetadata: {} });

    r2.failList = new Error("r2 down");
    const failed = await call("/account", { method: "DELETE" }, token);
    expect(failed.status).toBe(502);
    expect((await failed.json()).error).toBe("cloud_delete_failed");
    expect(env.DB.prepare("SELECT COUNT(*) AS n FROM accounts WHERE id = ?").bind(accountId).first().n).toBe(1);
    r2.failList = null;

    const deleted = await call("/account", { method: "DELETE" }, token);
    expect(deleted.status).toBe(200);
    expect(r2.keysFor(accountId)).toHaveLength(0);
    expect(r2.objects.has("u/someone-else/x/original")).toBe(true);
    for (const table of ["cloud_items", "cloud_accounts", "share_packages"]) {
      expect(env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first().n).toBe(0);
    }
    expect(env.DB.prepare("SELECT COUNT(*) AS n FROM share_items").first().n).toBe(0);
    expect(env.DB.prepare("SELECT COUNT(*) AS n FROM share_key_failures").first().n).toBe(0);
    expect((await call(`/s/${link.share.slug}/manifest.json?key=${link.key}`)).status).toBe(404);
  });
});

describe("share packages", () => {
  it("returns the plain key once and stores only a peppered hash", async () => {
    const { token } = await member();
    const a = await uploaded(token, png(), "第一张");
    const b = await uploaded(token, pdf(), "说明");
    const created = await share(token, [a.id, b.id, a.id], { title: "给同事" });
    expect(created.key).toMatch(/^[a-z2-7]{20}$/);
    expect(created.key_display).toMatch(/^[a-z2-7]{4}(-[a-z2-7]{4}){4}$/);
    expect(created.share).toMatchObject({ title: "给同事", item_count: 2, status: "active", include_summary: false, access_count: 0 });
    expect(created.share.slug).toMatch(/^[a-z2-7]{26}$/);
    expect(created.share.expires_at).toBe(new Date((now + 7 * DAY) * 1000).toISOString());
    expect(created.url).toBe(`${API}/s/${created.share.slug}`);
    expect(created.copy_for_people).toContain(created.url);
    expect(created.copy_for_people).toContain(`提取码：${created.key_display}`);
    expect(created.copy_for_ai).toContain(`${API}/mcp`);
    expect(created.copy_for_ai).toContain(`${API}/s/${created.share.slug}/manifest.json?key=${created.key}`);
    expect(created.copy_for_ai).toContain("能用 MCP 就连");
    expect(created.copy_for_ai).toContain(`建议 GET ${API}/s/${created.share.slug}/manifest.json 并带请求头 Authorization: Bearer ${created.key}`);
    expect(created.copy_for_ai).toContain("只能打开网址的，再用");

    const row = env.DB.prepare("SELECT * FROM share_packages WHERE id = ?").bind(created.share.id).first();
    expect(JSON.stringify(row)).not.toContain(created.key);
    expect(row.secret_hash).toHaveLength(43);
    expect(row.include_summary).toBe(0);
    const listed = await call("/cloud/shares", {}, token);
    const listedText = await listed.text();
    expect(listedText).not.toContain(created.key);
    expect(listedText).not.toContain(row.secret_hash);
    expect(JSON.parse(listedText).shares[0]).toMatchObject({ id: created.share.id, item_count: 2 });
  });

  it("validates item ids and expiry choices", async () => {
    const { token } = await member();
    const item = await uploaded(token);
    const other = await member("other@example.com");
    const foreign = await uploaded(other.token);
    const post = (body) => call("/cloud/shares", { method: "POST", body: JSON.stringify(body) }, token);
    expect((await post({ item_ids: [] })).status).toBe(400);
    expect((await post({ item_ids: Array.from({ length: 51 }, (_, i) => `id-${i}`) })).status).toBe(400);
    expect((await post({ item_ids: [foreign.id] })).status).toBe(400);
    expect((await post({ item_ids: [item.id], expires_in: "2d" })).status).toBe(400);
    const day = await share(token, [item.id], { expires_in: "1d" });
    expect(day.share.expires_at).toBe(new Date((now + DAY) * 1000).toISOString());
    const month = await share(token, [item.id], { expires_in: "30d" });
    expect(month.share.expires_at).toBe(new Date((now + 30 * DAY) * 1000).toISOString());
    const never = await share(token, [item.id], { expires_in: "never" });
    expect(never.share.expires_at).toBeNull();
    expect(never.copy_for_people).toContain("长期有效");
  });

  it("drops deleted items from a share without a 500", async () => {
    const { token } = await member();
    const a = await uploaded(token, png(), "a");
    const b = await uploaded(token, pdf(), "b");
    const link = await share(token, [a.id, b.id]);
    await call(`/cloud/items/${a.id}`, { method: "DELETE" }, token);
    const manifest = await call(`/s/${link.share.slug}/manifest.json?key=${link.key}`);
    expect(manifest.status).toBe(200);
    expect((await manifest.json()).items.map((item) => item.id)).toEqual([b.id]);
    expect((await call(`/s/${link.share.slug}/items/${a.id}?key=${link.key}`)).status).toBe(404);
    await call(`/cloud/items/${b.id}`, { method: "DELETE" }, token);
    const empty = await call(`/s/${link.share.slug}/manifest.json?key=${link.key}`);
    expect(empty.status).toBe(200);
    expect((await empty.json()).item_count).toBe(0);
    expect((await call(`/s/${link.share.slug}/download.zip?key=${link.key}`)).status).toBe(200);
    const html = await call(`/s/${link.share.slug}`, { headers: { accept: "text/html" } });
    expect(html.status).toBe(200);
    expect((await (await call("/cloud/shares", {}, token)).json()).shares[0].item_count).toBe(0);
  });

  it("answers expired, revoked, deleted-account, past-grace, and unknown links with the same 404", async () => {
    const owner = await member("owner@example.com");
    const item = await uploaded(owner.token);
    const expiring = await share(owner.token, [item.id], { expires_in: "1d" });
    const revoked = await share(owner.token, [item.id], { expires_in: "30d" });
    expect((await call(`/cloud/shares/${revoked.share.id}`, { method: "DELETE" }, owner.token)).status).toBe(200);
    // Revocation is immediate.
    const leaver = await member("leaver@example.com");
    const leaverItem = await uploaded(leaver.token);
    const deletedAccount = await share(leaver.token, [leaverItem.id]);
    expect((await call("/account", { method: "DELETE" }, leaver.token)).status).toBe(200);
    const lapsed = await member("lapsed@example.com", now + 60);
    const lapsedItem = await uploaded(lapsed.token);
    const pastGrace = await share(lapsed.token, [lapsedItem.id], { expires_in: "30d" });
    expect((await call(`/s/${expiring.share.slug}/manifest.json?key=${expiring.key}`)).status).toBe(200);
    now += 31 * DAY;
    makeDesktopMember(owner.accountId, now + 30 * DAY);

    const cases = [
      [expiring.share.slug, expiring.key],
      [revoked.share.slug, revoked.key],
      [deletedAccount.share.slug, deletedAccount.key],
      [pastGrace.share.slug, pastGrace.key],
      ["abcdefghijklmnopqrstuvwxyz", "aaaaaaaaaaaaaaaaaaaa"],
      ["not-a-slug", "x"],
    ];
    const json = [];
    const html = [];
    for (const [slug, key] of cases) {
      for (const path of [`/s/${slug}/manifest.json?key=${key}`, `/s/${slug}?key=${key}`, `/s/${slug}/items/x?key=${key}`]) {
        const response = await call(path);
        expect(response.status).toBe(404);
        json.push(await response.text());
      }
      const page = await call(`/s/${slug}`, { headers: { accept: "text/html" } });
      expect(page.status).toBe(404);
      html.push(await page.text());
      const unlock = await call(`/s/${slug}/unlock`, { method: "POST", body: `key=${key}`, headers: { "content-type": "application/x-www-form-urlencoded", accept: "text/html" } });
      expect(unlock.status).toBe(404);
      html.push(await unlock.text());
    }
    expect(new Set(json)).toEqual(new Set(['{"error":"not_found"}']));
    expect(new Set(html).size).toBe(1);
  });

  it("locks only the slug+IP for 15 minutes after 10 wrong keys from that IP in 10 minutes", async () => {
    const { token } = await member();
    const item = await uploaded(token);
    const link = await share(token, [item.id]);
    const from = (ip, key) => call(`/s/${link.share.slug}/manifest.json`, { headers: { authorization: `Bearer ${key}`, "cf-connecting-ip": ip } });
    const A = "198.51.100.7";
    const B = "203.0.113.9";
    for (let i = 1; i <= 9; i += 1) {
      const response = await from(A, `wrongwrongwrong${i}`);
      expect(response.status).toBe(401);
      expect((await response.json()).error).toBe("invalid_key");
    }
    const tenth = await from(A, "wrongwrongwrong10");
    expect(tenth.status).toBe(429);
    expect(tenth.headers.get("retry-after")).toBe("900");
    // While A is locked, A is refused even with the right key.
    const lockedRight = await from(A, link.key);
    expect(lockedRight.status).toBe(429);
    expect((await lockedRight.json()).error).toBe("share_locked");
    // B with the right key still gets in, and B's wrong keys are counted on their own.
    expect((await from(B, link.key)).status).toBe(200);
    expect((await from(B, "wrongwrongwrongb")).status).toBe(401);
    // MCP from A is locked too; MCP from B is not.
    const mcpA = await mcpCall("tools/call", { name: "get_share_manifest", arguments: { url_or_slug: link.url, key: link.key } }, { "cf-connecting-ip": A });
    expect(mcpA.result.isError).toBe(true);
    expect(mcpA.result.content[0].text).toContain("locked");
    const mcpB = await mcpCall("tools/call", { name: "get_share_manifest", arguments: { url_or_slug: link.url, key: link.key } }, { "cf-connecting-ip": B });
    expect(mcpB.result.isError).toBeFalsy();
    // The lock on another slug does not spill over either.
    const other = await share(token, [item.id]);
    expect((await call(`/s/${other.share.slug}/manifest.json`, { headers: { authorization: `Bearer ${other.key}`, "cf-connecting-ip": A } })).status).toBe(200);
    // Expiry: still locked one second before, open at 15 minutes.
    now += 15 * 60 - 1;
    expect((await from(A, link.key)).status).toBe(429);
    now += 1;
    expect((await from(A, link.key)).status).toBe(200);

    // Failures spread past the 10 minute window do not lock.
    for (let i = 0; i < 9; i += 1) await from("192.0.2.1", "wrongwrongwrongxx");
    now += 10 * 60 + 1;
    expect((await from("192.0.2.1", "wrongwrongwrongxx")).status).toBe(401);
    expect((await from("192.0.2.1", link.key)).status).toBe(200);
  });

  it("buckets share key failures by CF-Connecting-IP only, with one 'unknown' bucket when it is missing", async () => {
    const { token } = await member();
    const item = await uploaded(token);
    const link = await share(token, [item.id]);
    const get = (headers) => call(`/s/${link.share.slug}/manifest.json`, { headers });
    // No CF-Connecting-IP: X-Forwarded-For is ignored, so these all land in "unknown".
    for (let i = 1; i <= 10; i += 1) {
      const response = await get({ authorization: `Bearer wrongwrongwrong${i}`, "x-forwarded-for": `10.0.0.${i}` });
      expect(response.status).toBe(i < 10 ? 401 : 429);
    }
    expect((await get({ authorization: `Bearer ${link.key}` })).status).toBe(429);
    expect((await get({ authorization: `Bearer ${link.key}`, "x-forwarded-for": "10.9.9.9" })).status).toBe(429);
    // A real CF-Connecting-IP is a different bucket.
    expect((await get({ authorization: `Bearer ${link.key}`, "cf-connecting-ip": "198.51.100.20" })).status).toBe(200);
  });

  it("lets people unlock with the key once and then browse with a short signed cookie", async () => {
    const { token } = await member();
    const image = png(4, 4, 200);
    const a = await uploaded(token, image, "<b>截图</b>");
    const b = await uploaded(token, pdf(), "附件");
    const link = await share(token, [a.id, b.id], { title: "给朋友 <看>" });
    const slug = link.share.slug;

    const locked = await call(`/s/${slug}`, { headers: { accept: "text/html,application/xhtml+xml" } });
    expect(locked.status).toBe(200);
    expect(locked.headers.get("content-type")).toContain("text/html");
    expect(locked.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(locked.headers.get("referrer-policy")).toBe("no-referrer");
    expect(locked.headers.get("cache-control")).toBe("private, no-store");
    expect(locked.headers.get("content-security-policy")).toContain("default-src 'none'");
    const lockedHtml = await locked.text();
    expect(lockedHtml).toContain(`action="/s/${slug}/unlock"`);
    expect(lockedHtml).toContain("给朋友 &lt;看&gt;");
    expect(lockedHtml).not.toContain(a.id);
    expect(lockedHtml).toContain("#faf6f1");
    expect(lockedHtml).not.toMatch(/<script|https?:\/\/(?!api\.)/);

    const form = (key) => call(`/s/${slug}/unlock`, {
      method: "POST", body: `key=${encodeURIComponent(key)}`,
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "text/html" },
    });
    const wrong = await form("nope-nope-nope-nope-nope");
    expect(wrong.status).toBe(401);
    expect(await wrong.text()).toContain("提取码不对");
    expect(wrong.headers.get("set-cookie")).toBeNull();

    // People may type the grouped form, in upper case.
    const unlocked = await form(link.key_display.toUpperCase());
    expect(unlocked.status).toBe(303);
    expect(unlocked.headers.get("location")).toBe(`/s/${slug}`);
    const setCookie = unlocked.headers.get("set-cookie");
    expect(setCookie).toContain(`Path=/s/${slug}`);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Max-Age=3600");
    expect(setCookie).not.toContain(link.key);
    const cookie = setCookie.split(";")[0];

    const pageResponse = await call(`/s/${slug}`, { headers: { accept: "text/html", cookie } });
    const html = await pageResponse.text();
    expect(html).toContain("&lt;b&gt;截图&lt;/b&gt;");
    expect(html).toContain(`/s/${slug}/items/${a.id}?inline=1`);
    expect(html).toContain("下载原图");
    expect(html).toContain(`/s/${slug}/download.zip`);
    expect(html).toContain("全部下载（zip）");
    expect(html).not.toContain(link.key);

    const inline = await call(`/s/${slug}/items/${a.id}?inline=1`, { headers: { cookie } });
    expect(inline.status).toBe(200);
    expect(inline.headers.get("content-disposition")).toMatch(/^inline;/);
    expect(new Uint8Array(await inline.arrayBuffer())).toEqual(image);
    const attachment = await call(`/s/${slug}/items/${b.id}`, { headers: { cookie } });
    expect(attachment.headers.get("content-type")).toBe("application/pdf");
    expect(attachment.headers.get("content-disposition")).toMatch(/^attachment;/);
    expect(attachment.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    const zip = await call(`/s/${slug}/download.zip`, { headers: { cookie } });
    expect(zip.status).toBe(200);
    expect(readZip(new Uint8Array(await zip.arrayBuffer()))).toHaveLength(2);

    // The cookie is bound to this share and expires after an hour.
    const otherLink = await share(token, [a.id]);
    expect((await call(`/s/${otherLink.share.slug}/items/${a.id}`, { headers: { cookie } })).status).toBe(401);
    const forged = cookie.replace(/.$/, (c) => (c === "A" ? "B" : "A"));
    expect((await call(`/s/${slug}/items/${a.id}`, { headers: { cookie: forged } })).status).toBe(401);
    now += 3600;
    const stale = await call(`/s/${slug}`, { headers: { accept: "text/html", cookie } });
    expect(await stale.text()).toContain("输入提取码");
    expect((await call(`/s/${slug}/items/${a.id}`, { headers: { cookie } })).status).toBe(401);
    now -= 3600;
    // Revoking ends the cookie too.
    await call(`/cloud/shares/${link.share.id}`, { method: "DELETE" }, token);
    expect((await call(`/s/${slug}/items/${a.id}`, { headers: { cookie } })).status).toBe(404);
  });

  it("serves the AI door with ?key= and with Bearer, and download_url fetches the original", async () => {
    const { token } = await member();
    const image = png(9, 7, 120);
    const a = await uploaded(token, image, "screen");
    const b = await uploaded(token, pdf(), "notes.pdf");
    const link = await share(token, [b.id, a.id], { title: "AI 读一下" });
    const slug = link.share.slug;

    const byQuery = await call(`/s/${slug}/manifest.json?key=${link.key}`);
    expect(byQuery.status).toBe(200);
    expect(byQuery.headers.get("access-control-allow-origin")).toBe("*");
    expect(byQuery.headers.get("access-control-allow-credentials")).toBeNull();
    expect(byQuery.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    const manifest = await byQuery.json();
    expect(manifest).toMatchObject({ title: "AI 读一下", item_count: 2, expires_at: link.share.expires_at });
    expect(manifest.items.map((item) => item.id)).toEqual([b.id, a.id]);
    expect(manifest.items[1]).toMatchObject({ title: "screen", filename: "screen.png", bytes: 120, content_type: "image/png", width: 9, height: 7 });
    expect(manifest.items[1].download_url).toBe(`${API}/s/${slug}/items/${a.id}?key=${link.key}`);

    const byBearer = await call(`/s/${slug}/manifest.json`, { headers: { authorization: `Bearer ${link.key}` } });
    expect(byBearer.status).toBe(200);
    expect(await byBearer.json()).toEqual(manifest);

    const file = await call(manifest.items[1].download_url);
    expect(file.status).toBe(200);
    expect(file.headers.get("content-type")).toBe("image/png");
    expect(file.headers.get("content-disposition")).toContain('filename="screen.png"');
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(image);
    const fileBearer = await call(`/s/${slug}/items/${b.id}`, { headers: { authorization: `Bearer ${link.key}` } });
    expect(fileBearer.headers.get("content-type")).toBe("application/pdf");
    expect(new Uint8Array(await fileBearer.arrayBuffer())).toEqual(pdf());

    expect((await call(`/s/${slug}/manifest.json`)).status).toBe(401);
    expect((await call(`/s/${slug}/manifest.json?key=aaaaaaaaaaaaaaaaaaaa`)).status).toBe(401);
    const preflight = await call(`/s/${slug}/manifest.json`, { method: "OPTIONS", headers: { origin: "https://chat.example.com" } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
    expect(preflight.headers.get("access-control-allow-headers")).toContain("Authorization");
    // Account endpoints keep their own origin.
    const accountPreflight = await call("/cloud/items", { method: "OPTIONS" });
    expect(accountPreflight.headers.get("access-control-allow-origin")).toBe("https://scroll.mymomentsmaker.com");

    const after = await (await call("/cloud/shares", {}, token)).json();
    expect(after.shares[0].access_count).toBe(2);
    expect(after.shares[0].last_access_at).toBe(new Date(now * 1000).toISOString());
  });

  it("splits one link by Accept and key: a page for people, JSON for AI", async () => {
    const { token } = await member();
    const a = await uploaded(token);
    const link = await share(token, [a.id]);
    const browser = await call(link.url, { headers: { accept: "text/html,application/xhtml+xml,*/*;q=0.8" } });
    expect(browser.headers.get("content-type")).toContain("text/html");
    expect(await browser.text()).toContain("输入提取码");
    const withKey = await call(`${link.url}?key=${link.key}`, { headers: { accept: "text/html,*/*" } });
    expect(withKey.headers.get("content-type")).toContain("application/json");
    expect((await withKey.json()).items[0].id).toBe(a.id);
    const bearer = await call(link.url, { headers: { accept: "text/html", authorization: `Bearer ${link.key}` } });
    expect((await bearer.json()).item_count).toBe(1);
    const noKeyJson = await call(link.url, { headers: { accept: "application/json" } });
    expect(noKeyJson.status).toBe(401);
    expect((await noKeyJson.json()).error).toBe("share_key_required");
  });
});

let rpcId = 0;
async function mcpCall(method, params, extraHeaders = {}) {
  rpcId += 1;
  const response = await call("/mcp", {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId, method, params }),
    headers: { accept: "application/json, text/event-stream", ...extraHeaders },
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("access-control-allow-origin")).toBe("*");
  return response.json();
}

describe("MCP", () => {
  it("initializes, lists two read-only tools, and serves the manifest and items", async () => {
    const { token } = await member();
    const image = png(5, 6, 90);
    const a = await uploaded(token, image, "screen");
    const b = await uploaded(token, pdf(), "doc");
    const link = await share(token, [a.id, b.id]);

    const init = await mcpCall("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    expect(init.result.protocolVersion).toBe("2025-06-18");
    expect(init.result.capabilities.tools).toBeDefined();
    const notified = await call("/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
    expect(notified.status).toBe(202);
    expect((await call("/mcp")).status).toBe(405);

    const tools = await mcpCall("tools/list", {});
    expect(tools.result.tools.map((tool) => tool.name)).toEqual(["get_share_manifest", "get_share_item"]);
    expect(tools.result.tools.every((tool) => tool.annotations.readOnlyHint)).toBe(true);

    const manifest = await mcpCall("tools/call", { name: "get_share_manifest", arguments: { url_or_slug: link.url, key: link.key } });
    expect(manifest.result.isError).toBeUndefined();
    expect(manifest.result.structuredContent.items.map((item) => item.id)).toEqual([a.id, b.id]);
    expect(JSON.parse(manifest.result.content[0].text).item_count).toBe(2);
    const bySlug = await mcpCall("tools/call", { name: "get_share_manifest", arguments: { url_or_slug: link.share.slug, key: link.key_display } });
    expect(bySlug.result.structuredContent.item_count).toBe(2);

    const picture = await mcpCall("tools/call", { name: "get_share_item", arguments: { url_or_slug: link.url, key: link.key, item_id: a.id } });
    const imageContent = picture.result.content.find((part) => part.type === "image");
    expect(imageContent.mimeType).toBe("image/png");
    expect(new Uint8Array(Buffer.from(imageContent.data, "base64"))).toEqual(image);

    const document = await mcpCall("tools/call", { name: "get_share_item", arguments: { url_or_slug: link.url, key: link.key, item_id: b.id } });
    expect(document.result.content.some((part) => part.type === "image")).toBe(false);
    expect(document.result.structuredContent.download_url).toBe(`${API}/s/${link.share.slug}/items/${b.id}?key=${link.key}`);

    const wrong = await mcpCall("tools/call", { name: "get_share_manifest", arguments: { url_or_slug: link.url, key: "aaaaaaaaaaaaaaaaaaaa" } });
    expect(wrong.result.isError).toBe(true);
    const missing = await mcpCall("tools/call", { name: "get_share_manifest", arguments: { url_or_slug: "abcdefghijklmnopqrstuvwxyz", key: link.key } });
    expect(missing.result.isError).toBe(true);
    const unknownItem = await mcpCall("tools/call", { name: "get_share_item", arguments: { url_or_slug: link.url, key: link.key, item_id: "nope" } });
    expect(unknownItem.result.isError).toBe(true);
    const unknownTool = await mcpCall("tools/call", { name: "delete_everything", arguments: {} });
    expect(unknownTool.error.code).toBe(-32602);
  });

  it("returns a download_url instead of inline data for a large image", async () => {
    const { token } = await member();
    const big = png(100, 100, 4 * 1024 * 1024 + 1);
    const item = await uploaded(token, big, "huge");
    const link = await share(token, [item.id]);
    const result = await mcpCall("tools/call", { name: "get_share_item", arguments: { url_or_slug: link.url, key: link.key, item_id: item.id } });
    expect(result.result.content.some((part) => part.type === "image")).toBe(false);
    expect(result.result.structuredContent.download_url).toContain(`/items/${item.id}?key=`);
  });
});

describe("log redaction", () => {
  it("never prints a share key to the console", async () => {
    const { token } = await member();
    const item = await uploaded(token);
    const link = await share(token, [item.id]);
    const lines = [];
    for (const level of ["log", "warn", "error", "info", "debug"]) {
      vi.spyOn(console, level).mockImplementation((...args) => { lines.push(args.map(String).join(" ")); });
    }
    // Wrong keys and a lockout are logged.
    for (let i = 0; i < 10; i += 1) await call(`/s/${link.share.slug}/manifest.json?key=${link.key}x${i}`);
    now += 16 * 60;
    // A storage failure whose message carries the URL and the key.
    r2.failGet = new Error(`R2 failed for ${API}/s/${link.share.slug}/items/${item.id}?key=${link.key} (${link.key})`);
    expect((await call(`/s/${link.share.slug}/items/${item.id}?key=${link.key}`)).status).toBe(500);
    expect((await call(`/s/${link.share.slug}/items/${item.id}`, { headers: { authorization: `Bearer ${link.key}` } })).status).toBe(500);
    const mcp = await mcpCall("tools/call", { name: "get_share_item", arguments: { url_or_slug: link.url, key: link.key, item_id: item.id } });
    expect(mcp.error.code).toBe(-32603);
    r2.failGet = null;

    expect(lines.length).toBeGreaterThanOrEqual(13);
    for (const line of lines) {
      expect(line).not.toContain(link.key);
      expect(line).not.toContain(link.key_display);
    }
    expect(lines.some((line) => line.includes("[redacted]"))).toBe(true);
    expect(redactSecrets(`GET /s/x?a=1&key=${link.key}&b=2 Bearer ${link.key}`)).toBe("GET /s/x?a=1&key=[redacted]&b=2 Bearer [redacted]");
  });
});
