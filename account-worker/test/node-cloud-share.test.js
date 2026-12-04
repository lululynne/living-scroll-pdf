import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeChain, signJws } from "./apple-chain.js";
import { handleRequest, runScheduled as runScheduledWith } from "../src/index.ts";
import { FakeEmailSender } from "../src/email.ts";
import { FakePaddleClient, FetchPaddleClient } from "../src/paddle.ts";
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
  constructor() { this.db = new DatabaseSync(":memory:"); this.failBatch = null; }
  prepare(sql) { return new Prepared(this.db, sql); }
  exec(sql) { this.db.exec(sql); return { count: 0, duration: 0 }; }
  batch(statements) {
    if (this.failBatch && this.failBatch(statements)) throw new Error("D1 batch failed");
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
  constructor() { this.objects = new Map(); this.beforePut = null; this.failGet = null; this.failList = null; this.onPut = null; this.keepOnDelete = null; this.failDeleteFor = null; this.beforeDelete = null; }
  async put(key, value, options = {}) {
    const bytes = new Uint8Array(await new Response(value).arrayBuffer());
    if (this.beforePut) await this.beforePut(key);
    this.objects.set(key, { bytes, httpMetadata: options.httpMetadata ?? {} });
    if (this.onPut) await this.onPut(key);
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
  async head(key) {
    const object = this.objects.get(key);
    return object ? { key, size: object.bytes.length } : null;
  }
  async delete(keys) {
    if (this.beforeDelete) await this.beforeDelete(keys);
    for (const key of [].concat(keys)) {
      if (this.failDeleteFor && key.startsWith(this.failDeleteFor)) throw new Error("r2 delete failed");
      // Simulates a delete that reports success but leaves the object behind.
      if (this.keepOnDelete && this.keepOnDelete(key)) continue;
      this.objects.delete(key);
    }
  }
  async list({ prefix = "", cursor, limit = 1000 } = {}) {
    if (this.failList) throw this.failList;
    const keys = [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort();
    const start = cursor ? Number(cursor) : 0;
    const page = keys.slice(start, start + limit);
    const truncated = start + limit < keys.length;
    return { objects: page.map((key) => ({ key, size: this.objects.get(key).bytes.length })), truncated, cursor: truncated ? String(start + limit) : undefined };
  }
  keysFor(accountId) { return [...this.objects.keys()].filter((key) => key.startsWith(`u/${accountId}/`)); }
  trashKeysFor(accountId) { return [...this.objects.keys()].filter((key) => key.startsWith(`trash/u/${accountId}/`)); }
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
  // Revision 19: cleanup is off unless set. Most tests here exercise it; the revision 19 block also runs with it unset.
  CLOUD_PURGE_ENABLED: "1",
};
const API = "https://api.scroll.mymomentsmaker.com";
const DAY = 86400;
const START = Math.floor(Date.parse("2026-12-04T02:00:00.000Z") / 1000);
const emailSender = new FakeEmailSender();
const paddle = new FakePaddleClient();
let now = START;

/** The cron, asking the Paddle stand-in unless a test passes another client. */
function runScheduled(targetEnv, at, services = {}) {
  return runScheduledWith(targetEnv, at, { paddleClient: paddle, ...services });
}

// No test reaches the network: a real Paddle call is a test bug.
globalThis.fetch = async (input) => { throw new Error(`network disabled in tests: ${String(input)}`); };

const migrations = readdirSync(new URL("../migrations", import.meta.url))
  .filter((name) => name.endsWith(".sql")).sort()
  .map((name) => readFileSync(new URL(`../migrations/${name}`, import.meta.url), "utf8"));
env.DB.exec(migrations.join("\n"));

const TABLES = [
  "share_locks", "pending_uploads", "cloud_maintenance_state", "share_items", "share_packages", "cloud_items", "cloud_accounts",
  "apple_notifications", "deleted_apple_transactions", "entitlements", "deleted_paddle_subscriptions",
  "reconcile_events", "usage_events", "usage_daily", "checkout_tickets", "subscriptions", "account_paddle_customers", "webhook_logs",
  "webhook_events", "sessions", "auth_codes", "rate_limits", "accounts",
];

beforeEach(() => {
  env.DB.batch(TABLES.map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
  r2.objects.clear();
  r2.failGet = null;
  r2.failList = null;
  r2.onPut = null;
  r2.beforePut = null;
  r2.keepOnDelete = null;
  r2.failDeleteFor = null;
  r2.beforeDelete = null;
  env.DB.failBatch = null;
  emailSender.messages.splice(0);
  paddle.subscriptionsByCustomer.clear();
  paddle.subscriptionsById.clear();
  paddle.listFailure = null;
  paddle.listCalls.splice(0);
  mirroredAt.clear();
  lastCustomData.clear();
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
  if (path === "/paddle/webhook" && typeof init.body === "string") mirrorAtPaddle(init.body);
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
    // Revision 19: stage one moves the objects to trash and marks the row.
    expect((await runScheduled(env, now, { cloudNotifier: notifier })).purged).toBe(0);
    expect(r2.keysFor(lapsed.accountId)).toHaveLength(0);
    expect(r2.trashKeysFor(lapsed.accountId)).toEqual([`trash/u/${lapsed.accountId}/${item.id}/${now}/original`]);
    expect(env.DB.prepare("SELECT trashed_at FROM cloud_items WHERE id = ?").bind(item.id).first().trashed_at).toBe(now);
    now += 7 * DAY;
    const result = await runScheduled(env, now, { cloudNotifier: notifier });
    expect(result.purged).toBe(1);
    expect(r2.keysFor(lapsed.accountId)).toHaveLength(0);
    expect(r2.trashKeysFor(lapsed.accountId)).toHaveLength(0);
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
    expect(env.DB.prepare("SELECT COUNT(*) AS n FROM share_locks").first().n).toBe(0);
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
    // Before the key: a generic title and the brand only. No share title, expiry, or item count.
    expect(lockedHtml).toContain("<title>有人给你分享了长截图 · 卷轴PDF</title>");
    expect(lockedHtml).toContain("<h1>有人给你分享了长截图</h1>");
    expect(lockedHtml).not.toContain("给朋友");
    expect(lockedHtml).not.toContain("有效期");
    expect(lockedHtml).not.toContain("个文件");
    expect(lockedHtml).not.toContain(a.id);
    expect(lockedHtml).toContain("#faf6f1");
    expect(lockedHtml).not.toMatch(/<script|https?:\/\/(?!api\.)/);

    const form = (key) => call(`/s/${slug}/unlock`, {
      method: "POST", body: `key=${encodeURIComponent(key)}`,
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "text/html" },
    });
    const wrong = await form("nope-nope-nope-nope-nope");
    expect(wrong.status).toBe(401);
    const wrongHtml = await wrong.text();
    expect(wrongHtml).toContain("提取码不对");
    expect(wrongHtml).not.toContain("给朋友");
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
    expect(html).toContain("给朋友 &lt;看&gt;");
    expect(html).toContain("2 个文件");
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
    // ?key= manifest: download URLs carry a 10 minute token, never the long key.
    expect(JSON.stringify(manifest)).not.toContain(link.key);
    expect(manifest.items[1].download_url).toMatch(new RegExp(`^${API}/s/${slug}/items/${a.id}\\?t=\\d+\\.[A-Za-z0-9_-]{43}$`));
    expect(manifest.zip_url).toMatch(new RegExp(`^${API}/s/${slug}/download\\.zip\\?t=`));
    expect(manifest.download_urls_expire_at).toBe(new Date((now + 600) * 1000).toISOString());

    const byBearer = await call(`/s/${slug}/manifest.json`, { headers: { authorization: `Bearer ${link.key}` } });
    expect(byBearer.status).toBe(200);
    const bearerManifest = await byBearer.json();
    // Bearer manifest: plain URLs, the client keeps sending the header.
    expect(JSON.stringify(bearerManifest)).not.toContain(link.key);
    expect(bearerManifest.items[1].download_url).toBe(`${API}/s/${slug}/items/${a.id}`);
    expect(bearerManifest.zip_url).toBe(`${API}/s/${slug}/download.zip`);
    expect(bearerManifest.download_urls_expire_at).toBeUndefined();
    expect((await call(bearerManifest.items[1].download_url)).status).toBe(401);
    expect((await call(bearerManifest.items[1].download_url, { headers: { authorization: `Bearer ${link.key}` } })).status).toBe(200);

    // A token opens only its own item, and the zip token only the zip.
    const tokenA = new URL(manifest.items[1].download_url).searchParams.get("t");
    expect((await call(`/s/${slug}/items/${b.id}?t=${tokenA}`)).status).toBe(401);
    expect((await call(`/s/${slug}/download.zip?t=${tokenA}`)).status).toBe(401);
    expect((await call(manifest.zip_url)).status).toBe(200);
    const otherShare = await share(token, [a.id]);
    expect((await call(`/s/${otherShare.share.slug}/items/${a.id}?t=${tokenA}`)).status).toBe(401);
    expect((await call(`/s/${slug}/items/${a.id}?t=${tokenA.replace(/.$/, (c) => (c === "A" ? "B" : "A"))}`)).status).toBe(401);

    const file = await call(manifest.items[1].download_url);
    expect(file.status).toBe(200);
    expect(file.headers.get("content-type")).toBe("image/png");
    expect(file.headers.get("content-disposition")).toContain('filename="screen.png"');
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(image);
    const fileBearer = await call(`/s/${slug}/items/${b.id}`, { headers: { authorization: `Bearer ${link.key}` } });
    expect(fileBearer.headers.get("content-type")).toBe("application/pdf");
    expect(new Uint8Array(await fileBearer.arrayBuffer())).toEqual(pdf());

    // Tokens end after 10 minutes.
    now += 600;
    expect((await call(manifest.items[1].download_url)).status).toBe(401);
    now -= 600;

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
    expect(after.shares.find((row) => row.id === link.share.id).access_count).toBe(2);
    expect(after.shares.find((row) => row.id === link.share.id).last_access_at).toBe(new Date(now * 1000).toISOString());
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
    expect(document.result.structuredContent.download_url).toMatch(new RegExp(`^${API}/s/${link.share.slug}/items/${b.id}\\?t=`));
    expect(JSON.stringify(document.result)).not.toContain(link.key);
    expect((await call(document.result.structuredContent.download_url)).status).toBe(200);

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
    expect(result.result.structuredContent.download_url).toContain(`/items/${item.id}?t=`);
    expect(result.result.structuredContent.download_url).not.toContain(link.key);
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

// ---------- Revision 2 ----------

function count(sql, ...values) {
  return Number(env.DB.prepare(`SELECT COUNT(*) AS n FROM ${sql}`).bind(...values).first().n);
}

function cloudRow(accountId) {
  return env.DB.prepare("SELECT * FROM cloud_accounts WHERE account_id = ?").bind(accountId).first();
}

/**
 * A local row recorded a minute ago, and Paddle reports it active. Deletion
 * goes by Paddle's answer: change it with paddleSays.
 */
function activePaddleSubscription(accountId, id = `sub_${accountId.slice(0, 8)}`) {
  env.DB.prepare(
    `INSERT INTO subscriptions (id, account_id, source, status, current_period_ends_at, occurred_at, updated_at, attribution)
     VALUES (?, ?, 'paddle', 'active', ?, ?, ?, 'hard')`,
  ).bind(id, accountId, new Date((now + 30 * DAY) * 1000).toISOString(), now - 60, now - 60).run();
  paddleSays(id);
  return id;
}

/** The customer id on a local subscription row, or null. */
function paddleCustomerOf(subscriptionId) {
  return env.DB.prepare("SELECT paddle_customer_id FROM subscriptions WHERE id = ?").bind(subscriptionId).first()?.paddle_customer_id ?? null;
}

/** occurred_at of the newest subscription event mirrored per subscription id. */
const mirroredAt = new Map();

/**
 * Paddle knows every subscription it sends an event about: a subscription
 * event the tests send is also what the stand-in reports (the newest event
 * per subscription wins). A transaction of a subscription Paddle has no state
 * for yet makes it active.
 */
function mirrorAtPaddle(body) {
  let event;
  try { event = JSON.parse(body); } catch { return; }
  const data = event?.data ?? {};
  if (String(event?.event_type ?? "").startsWith("transaction.")) {
    if (data.subscription_id && !paddle.subscriptionsById.has(data.subscription_id)) {
      paddleSays(data.subscription_id, "active", null, data.customer_id ?? null);
    }
    return;
  }
  if (!String(event?.event_type ?? "").startsWith("subscription.")) return;
  if (!data.id) return;
  const at = Date.parse(event.occurred_at ?? "") || 0;
  if ((mirroredAt.get(data.id) ?? -Infinity) > at) return;
  mirroredAt.set(data.id, at);
  const status = data.status || event.event_type.slice("subscription.".length);
  paddleSays(data.id, status, data.scheduled_change?.action ?? null, data.customer_id ?? null);
}

/** What Paddle reports right now for a subscription id (and its customer id, when given). */
function paddleSays(subscriptionId, status = "active", scheduledChange = null, customerId = null) {
  const state = { id: subscriptionId, status, scheduledChange };
  paddle.subscriptionsById.set(subscriptionId, state);
  if (customerId) {
    const others = (paddle.subscriptionsByCustomer.get(customerId) ?? []).filter((entry) => entry.id !== subscriptionId);
    paddle.subscriptionsByCustomer.set(customerId, [...others, state]);
  }
}

/** An env whose DB runs `after(sql)` right after any statement whose SQL matches. */
function hookedEnv(match, after) {
  const inner = env.DB;
  const wrap = (statement, sql) => ({
    inner: statement,
    bind: (...values) => wrap(statement.bind(...values), sql),
    async run() { const out = await statement.run(); if (match(sql)) await after(sql); return out; },
    async first(...args) { const out = await statement.first(...args); if (match(sql)) await after(sql); return out; },
    async all() { const out = await statement.all(); if (match(sql)) await after(sql); return out; },
  });
  return { ...env, DB: { prepare: (sql) => wrap(inner.prepare(sql), sql), batch: (statements) => inner.batch(statements.map((statement) => statement.inner)), exec: (sql) => inner.exec(sql) } };
}

/** An env whose DB counts statements the way D1 bills them (batch members count one each). */
function countedEnv() {
  const inner = env.DB;
  const counter = { n: 0 };
  const wrap = (statement) => ({
    inner: statement,
    bind: (...values) => wrap(statement.bind(...values)),
    run() { counter.n += 1; return statement.run(); },
    first(...args) { counter.n += 1; return statement.first(...args); },
    all() { counter.n += 1; return statement.all(); },
  });
  const batch = (statements) => { counter.n += statements.length; return inner.batch(statements.map((statement) => statement.inner)); };
  return { counter, env: { ...env, DB: { prepare: (sql) => wrap(inner.prepare(sql)), batch, exec: (sql) => inner.exec(sql) } } };
}

function rawLapsedAccount(id, until) {
  env.DB.prepare(
    "INSERT INTO accounts (id, email, plan, member_until, created_at, updated_at) VALUES (?, ?, 'member', ?, ?, ?)",
  ).bind(id, `${id}@example.com`, new Date(until * 1000).toISOString(), START, START).run();
}

function rawItem(accountId, itemId, { deleted = false, object = true } = {}) {
  env.DB.prepare(
    `INSERT INTO cloud_items (id, account_id, title, bytes, sha256, crc32, content_type, created_at, deleted_at)
     VALUES (?, ?, 't', 1, 'x', 0, 'image/png', ?, ?)`,
  ).bind(itemId, accountId, START, deleted ? START : null).run();
  if (object) r2.objects.set(`u/${accountId}/${itemId}/original`, { bytes: new Uint8Array([1]), httpMetadata: {} });
}

async function paddleSignature(payload, timestamp = now) {
  const encoder = new TextEncoder();
  const signed = encoder.encode(`${timestamp}:${payload}`);
  const key = await crypto.subtle.importKey("raw", encoder.encode(env.PADDLE_WEBHOOK_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, signed));
  return `ts=${timestamp};h1=${[...mac].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

describe("revision 2: account deletion", () => {
  it("an active Paddle subscription refuses deletion with 409 and touches no file or row; nothing calls Paddle to cancel (revision 15)", async () => {
    const { token, accountId } = await member("cancel-first@example.com");
    const item = await uploaded(token);
    activePaddleSubscription(accountId);
    const client = trackingPaddle();
    const response = await call("/account", { method: "DELETE" }, token, { paddleClient: client });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "subscription_active", message: "请先在账单页取消订阅，再删除账户" });
    expect(client.canceled).toEqual([]);
    expect(r2.objects.has(`u/${accountId}/${item.id}/original`)).toBe(true);
    expect(count("cloud_items WHERE account_id = ?", accountId)).toBe(1);
    expect(cloudRow(accountId)).toBeNull();
    // Nothing is frozen either: the member can keep working.
    expect((await upload(token, png())).status).toBe(201);
    expect((await call(`/cloud/items/${item.id}/download`, {}, token)).status).toBe(200);
  });

  it("marks the account deleting, refuses cloud writes, and resumes from the mark", async () => {
    const { token, accountId } = await member("resume@example.com");
    const item = await uploaded(token);
    const subscription = activePaddleSubscription(accountId);
    env.DB.prepare("UPDATE subscriptions SET status = 'canceled' WHERE id = ?").bind(subscription).run();
    paddleSays(subscription, "canceled");
    const paddleClient = trackingPaddle();
    r2.failList = new Error("r2 down");
    const first = await call("/account", { method: "DELETE" }, token, { paddleClient });
    expect(first.status).toBe(502);
    expect((await first.json()).error).toBe("cloud_delete_failed");
    expect(cloudRow(accountId).deleting_at).toBe(now);
    r2.failList = null;

    const blockedUpload = await upload(token, png());
    expect(blockedUpload.status).toBe(409);
    expect((await blockedUpload.json()).error).toBe("cloud_account_frozen");
    const blockedShare = await call("/cloud/shares", { method: "POST", body: JSON.stringify({ item_ids: [item.id] }) }, token);
    expect(blockedShare.status).toBe(409);
    expect(count("pending_uploads")).toBe(0);

    now += 60;
    const retry = await call("/account", { method: "DELETE" }, token, { paddleClient });
    expect(retry.status).toBe(200);
    expect(paddleClient.canceled).toEqual([]);
    expect(r2.keysFor(accountId)).toHaveLength(0);
    expect(count("accounts WHERE id = ?", accountId)).toBe(0);
    expect(count("cloud_accounts")).toBe(0);
    expect(count("subscriptions WHERE id = ?", subscription)).toBe(0);
    expect(count("deleted_paddle_subscriptions")).toBe(0);
  });

  it("lists the prefix once more and refuses to remove rows while any object is left", async () => {
    const { token, accountId } = await member("leftover@example.com");
    const item = await uploaded(token);
    const stuck = `u/${accountId}/${item.id}/original`;
    r2.keepOnDelete = (key) => key === stuck;
    const failed = await call("/account", { method: "DELETE" }, token);
    expect(failed.status).toBe(502);
    expect((await failed.json()).error).toBe("cloud_delete_failed");
    expect(count("accounts WHERE id = ?", accountId)).toBe(1);
    expect(count("cloud_items WHERE account_id = ?", accountId)).toBe(1);
    r2.keepOnDelete = null;
    expect((await call("/account", { method: "DELETE" }, token)).status).toBe(200);
    expect(r2.objects.has(stuck)).toBe(false);
  });

  it("returns 502 when the final D1 batch fails, and a retry finishes", async () => {
    const { token, accountId } = await member("rows-fail@example.com");
    await uploaded(token);
    env.DB.failBatch = (statements) => statements.length > 5;
    const failed = await call("/account", { method: "DELETE" }, token);
    expect(failed.status).toBe(502);
    expect((await failed.json()).error).toBe("account_delete_failed");
    expect(r2.keysFor(accountId)).toHaveLength(0);
    expect(cloudRow(accountId).deleting_at).not.toBeNull();
    env.DB.failBatch = null;
    expect((await call("/account", { method: "DELETE" }, token)).status).toBe(200);
    expect(count("accounts WHERE id = ?", accountId)).toBe(0);
  });

  it("answers 503 cloud_unavailable without the R2 binding when the account has any cloud row, soft-deleted included", async () => {
    const noBucket = { ...env, SCROLL_CLOUD: undefined };
    const callNoBucket = (path, init, token) => handleRequest(request(path, init, token), noBucket, () => now, { emailSender, paddleClient: paddle });
    const { token, accountId } = await member("nobucket@example.com");
    const item = await uploaded(token);
    expect((await call(`/cloud/items/${item.id}`, { method: "DELETE" }, token)).status).toBe(200);
    const refused = await callNoBucket("/account", { method: "DELETE" }, token);
    expect(refused.status).toBe(503);
    expect((await refused.json()).error).toBe("cloud_unavailable");
    expect(count("accounts WHERE id = ?", accountId)).toBe(1);
    expect(cloudRow(accountId)).toBeNull();

    const plain = await login("nocloud@example.com");
    expect((await callNoBucket("/account", { method: "DELETE" }, plain.token)).status).toBe(200);
  });
});

describe("revision 2: uploads racing deletion and cleanup", () => {
  it("drops an upload whose bytes land after deletion started, with 409", async () => {
    const { token, accountId } = await member("race@example.com");
    r2.onPut = async () => {
      env.DB.prepare("INSERT INTO cloud_accounts (account_id, updated_at, deleting_at) VALUES (?, ?, ?)").bind(accountId, now, now).run();
    };
    const response = await upload(token, png());
    expect(response.status).toBe(409);
    expect((await response.json()).error).toBe("cloud_account_frozen");
    expect(r2.keysFor(accountId)).toHaveLength(0);
    expect(count("pending_uploads")).toBe(0);
    expect(count("cloud_items WHERE account_id = ?", accountId)).toBe(0);
  });

  it("refuses an upload while a fresh purge claim holds the account, and allows it once the claim is stale", async () => {
    const { token, accountId } = await member("claimed@example.com");
    env.DB.prepare("INSERT INTO cloud_accounts (account_id, updated_at, purge_claimed_at) VALUES (?, ?, ?)").bind(accountId, now, now - 60).run();
    expect((await upload(token, png())).status).toBe(409);
    env.DB.prepare("UPDATE cloud_accounts SET purge_claimed_at = ? WHERE account_id = ?").bind(now - 30 * 60, accountId).run();
    expect((await upload(token, png())).status).toBe(201);
  });

  it("records a pending upload before writing and clears it with the booking; a failed booking drops the object", async () => {
    const { token, accountId } = await member("pending@example.com");
    let pendingDuringPut = 0;
    r2.onPut = async () => { pendingDuringPut = count("pending_uploads WHERE account_id = ?", accountId); };
    await uploaded(token);
    expect(pendingDuringPut).toBe(1);
    expect(count("pending_uploads")).toBe(0);
    r2.onPut = null;

    env.DB.failBatch = (statements) => statements.length === 2 && statements[1].sql.includes("pending_uploads");
    const failed = await upload(token, png());
    expect(failed.status).toBe(500);
    expect((await failed.json()).error).toBe("cloud_upload_failed");
    env.DB.failBatch = null;
    expect(r2.keysFor(accountId)).toHaveLength(1);
    expect(count("pending_uploads")).toBe(0);
  });

  it("reclaims pending uploads older than 24 hours: unbooked objects go, booked and younger ones stay", async () => {
    const { token, accountId } = await member("reclaim@example.com", now + 365 * DAY);
    const booked = await uploaded(token);
    const orphanKey = `u/${accountId}/orphan/original`;
    r2.objects.set(orphanKey, { bytes: new Uint8Array([1]), httpMetadata: {} });
    const freshKey = `u/${accountId}/fresh/original`;
    r2.objects.set(freshKey, { bytes: new Uint8Array([1]), httpMetadata: {} });
    const insert = env.DB.prepare("INSERT INTO pending_uploads (item_id, account_id, object_key, created_at) VALUES (?, ?, ?, ?)");
    insert.bind("orphan", accountId, orphanKey, now - DAY).run();
    insert.bind(booked.id, accountId, `u/${accountId}/${booked.id}/original`, now - DAY - 3600).run();
    insert.bind("fresh", accountId, freshKey, now - DAY + 60).run();
    const result = await runScheduled(env, now);
    expect(result.reclaimed).toBe(2);
    expect(r2.objects.has(orphanKey)).toBe(false);
    expect(r2.objects.has(`u/${accountId}/${booked.id}/original`)).toBe(true);
    expect(r2.objects.has(freshKey)).toBe(true);
    expect(env.DB.prepare("SELECT item_id FROM pending_uploads").all().results).toEqual([{ item_id: "fresh" }]);
  });
});

describe("revision 2: cron claims", () => {
  async function lapsedWithItem(email) {
    const session = await member(email, START + DAY);
    const item = await uploaded(session.token);
    const link = await share(session.token, [item.id], { expires_in: "30d" });
    return { ...session, item, link, graceEnds: START + DAY + 30 * DAY };
  }

  it("skips an account that renews between the claim and the recheck, and releases the claim", async () => {
    const lapsed = await lapsedWithItem("renew-race@example.com");
    now = lapsed.graceEnds + 1;
    const hooked = hookedEnv((sql) => sql.includes("purge_claimed_at = excluded.purge_claimed_at"), () => {
      makeDesktopMember(lapsed.accountId, now + 30 * DAY);
    });
    const result = await runScheduled(hooked, now);
    expect(result.purged).toBe(0);
    expect(r2.keysFor(lapsed.accountId)).toHaveLength(1);
    expect(count("cloud_items WHERE account_id = ?", lapsed.accountId)).toBe(1);
    expect(cloudRow(lapsed.accountId).purge_claimed_at).toBeNull();
  });

  it("deletes nothing when the claim is released between the claim and the start mark", async () => {
    const lapsed = await lapsedWithItem("released@example.com");
    now = lapsed.graceEnds + 1;
    const hooked = hookedEnv((sql) => sql.includes("RETURNING purge_started_at"), () => {
      env.DB.prepare("UPDATE cloud_accounts SET purge_claimed_at = NULL WHERE account_id = ?").bind(lapsed.accountId).run();
    });
    expect((await runScheduled(hooked, now)).purged).toBe(0);
    expect(r2.keysFor(lapsed.accountId)).toHaveLength(1);
    expect(count("cloud_items WHERE account_id = ?", lapsed.accountId)).toBe(1);
    expect(count("share_packages WHERE account_id = ?", lapsed.accountId)).toBe(1);
    expect(cloudRow(lapsed.accountId).purge_started_at).toBeNull();
  });

  it("leaves an account alone while another run holds a fresh claim, and takes over one older than 30 minutes", async () => {
    const lapsed = await lapsedWithItem("held@example.com");
    now = lapsed.graceEnds + 1;
    env.DB.prepare("INSERT INTO cloud_accounts (account_id, updated_at, purge_claimed_at) VALUES (?, ?, ?)").bind(lapsed.accountId, now, now - 60).run();
    expect((await runScheduled(env, now)).purged).toBe(0);
    expect(r2.keysFor(lapsed.accountId)).toHaveLength(1);
    env.DB.prepare("UPDATE cloud_accounts SET purge_claimed_at = ? WHERE account_id = ?").bind(now - 30 * 60, lapsed.accountId).run();
    expect((await runScheduled(env, now)).purged).toBe(0); // revision 19: stage one, to trash
    expect(r2.keysFor(lapsed.accountId)).toHaveLength(0);
    expect(r2.trashKeysFor(lapsed.accountId)).toHaveLength(1);
    expect(cloudRow(lapsed.accountId).purge_claimed_at).toBeNull();
    now += 7 * DAY;
    expect((await runScheduled(env, now)).purged).toBe(1);
    expect(r2.trashKeysFor(lapsed.accountId)).toHaveLength(0);
    expect(count("cloud_items WHERE account_id = ?", lapsed.accountId)).toBe(0);
    expect(cloudRow(lapsed.accountId).purge_claimed_at).toBeNull();
  });

  it("clears a claim when /me sees the account active, and on a Paddle renewal", async () => {
    const { token, accountId } = await member("claim-me@example.com");
    const setClaim = () => env.DB.prepare(
      `INSERT INTO cloud_accounts (account_id, updated_at, purge_claimed_at) VALUES (?, ?, ?)
       ON CONFLICT(account_id) DO UPDATE SET purge_claimed_at = excluded.purge_claimed_at`,
    ).bind(accountId, now, now).run();
    setClaim();
    expect((await call("/me", {}, token)).status).toBe(200);
    expect(cloudRow(accountId).purge_claimed_at).toBeNull();

    // Revision 18: /me stops a claim while the cloud is still kept (member or in the grace); past the grace it stays.
    env.DB.prepare("UPDATE accounts SET plan = 'free', member_until = ? WHERE id = ?").bind(new Date((now - 31 * DAY) * 1000).toISOString(), accountId).run();
    setClaim();
    expect((await call("/me", {}, token)).status).toBe(200);
    expect(cloudRow(accountId).purge_claimed_at).toBe(now); // grace over: the claim stays

    const subscription = activePaddleSubscription(accountId, "sub_cloud_renew");
    const payload = JSON.stringify({
      event_id: "evt_cloud_renew",
      event_type: "transaction.completed",
      occurred_at: new Date((now + 1) * 1000).toISOString(),
      data: {
        id: "txn_cloud_renew", subscription_id: subscription, customer_id: "ctm_cloud",
        items: [{ price: { id: "pri_test_monthly" } }],
        billing_period: { ends_at: new Date((now + 30 * DAY) * 1000).toISOString() },
      },
    });
    const webhook = await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await paddleSignature(payload) }, body: payload });
    expect(webhook.status).toBe(200);
    expect(cloudRow(accountId).purge_claimed_at).toBeNull();
  });

  it("walks accounts by cursor, at most 100 per run and under 1000 D1 statements, soft-deleted-only accounts included", async () => {
    const total = 230;
    const until = START - 40 * DAY;
    for (let i = 0; i < total; i += 1) {
      const id = `acct-${String(i).padStart(4, "0")}`;
      rawLapsedAccount(id, until);
      if (i === 7) rawItem(id, `item-${i}`, { deleted: true, object: false });
      else rawItem(id, `item-${i}`);
    }
    let runs = 0;
    let purged = 0;
    const until0 = async (where) => {
      while (count(`cloud_items${where}`) > 0) {
        runs += 1;
        expect(runs).toBeLessThan(30);
        const counted = countedEnv();
        const result = await runScheduled(counted.env, now);
        expect(result.checked).toBeLessThanOrEqual(100);
        expect(counted.counter.n).toBeLessThan(1000);
        expect(result.queries).toBe(counted.counter.n);
        purged += result.purged;
      }
    };
    // Revision 19: stage one (to trash) for every account, then stage two 7 days later.
    await until0(" WHERE trashed_at IS NULL");
    expect(purged).toBe(0);
    expect(runs).toBeGreaterThanOrEqual(3);
    now += 7 * DAY;
    await until0("");
    expect(purged).toBe(total);
    expect(r2.objects.size).toBe(0);
    expect(count("cloud_items")).toBe(0);
  });

  it("logs and skips one failing account, finishes the others, and retries it on the next run", async () => {
    const until = START - 40 * DAY;
    for (const id of ["acct-a", "acct-b", "acct-c"]) { rawLapsedAccount(id, until); rawItem(id, `item-${id}`); }
    r2.failDeleteFor = "u/acct-b/";
    const errors = [];
    vi.spyOn(console, "error").mockImplementation((line) => { errors.push(String(line)); });
    const first = await runScheduled(env, now);
    expect(first).toMatchObject({ purged: 0, failed: 1, wrapped: true });
    expect(errors.some((line) => line.includes("cloud_maintenance_account_failed") && line.includes("acct-b"))).toBe(true);
    expect(r2.keysFor("acct-b")).toHaveLength(1);
    expect(r2.trashKeysFor("acct-a")).toHaveLength(1);
    expect(cloudRow("acct-b").purge_claimed_at).toBeNull();
    r2.failDeleteFor = null;
    // Revision 19, 7 days on: a and c leave trash. b's original never moved, so b goes back to untrashed, moves again, and waits.
    now += 7 * DAY;
    expect((await runScheduled(env, now)).purged).toBe(2);
    expect(r2.keysFor("acct-b")).toHaveLength(1);
    expect((await runScheduled(env, now + 60)).purged).toBe(0);
    expect(r2.keysFor("acct-b")).toHaveLength(0);
    expect(r2.trashKeysFor("acct-b")).toHaveLength(1);
    now += 7 * DAY + 60;
    expect((await runScheduled(env, now)).purged).toBe(1);
    expect(count("cloud_items")).toBe(0);
    expect(r2.objects.size).toBe(0);
  });

  it("sends a reminder before marking it; a failed send leaves it unmarked and the run goes on", async () => {
    const until = START + DAY;
    const a = await member("notice-a@example.com", until);
    await uploaded(a.token);
    const b = await member("notice-b@example.com", until);
    await uploaded(b.token);
    now = until + 30 * DAY - 7 * DAY;
    const sent = [];
    const flaky = { async notifyCloudExpiry(notice) { if (notice.accountId === a.accountId) throw new Error("mail down"); sent.push(notice.accountId); } };
    vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await runScheduled(env, now, { cloudNotifier: flaky });
    expect(result).toMatchObject({ notices: 1, failed: 1 });
    expect(sent).toEqual([b.accountId]);
    expect(cloudRow(a.accountId)?.notice_7d_at ?? null).toBeNull();
    expect(cloudRow(b.accountId).notice_7d_at).toBe(now);
    const working = { async notifyCloudExpiry(notice) { sent.push(notice.accountId); } };
    await runScheduled(env, now + 60, { cloudNotifier: working });
    expect(sent).toEqual([b.accountId, a.accountId]);
    expect(cloudRow(a.accountId).notice_7d_at).toBe(now + 60);
  });
});

describe("revision 2: share keys, pages, and zips", () => {
  it("counts and locks in one step: after 20 parallel wrong keys the lock is in place", async () => {
    const { token } = await member();
    const item = await uploaded(token);
    const link = await share(token, [item.id]);
    const ip = "198.51.100.77";
    const from = (key) => call(`/s/${link.share.slug}/manifest.json`, { headers: { authorization: `Bearer ${key}`, "cf-connecting-ip": ip } });
    const responses = await Promise.all(Array.from({ length: 20 }, (_, i) => from(`wrongwrongwrong${i}`)));
    const statuses = responses.map((response) => response.status).sort();
    expect(statuses.filter((status) => status === 401)).toHaveLength(9);
    expect(statuses.filter((status) => status === 429)).toHaveLength(11);
    expect((await from(link.key)).status).toBe(429);
    const row = env.DB.prepare("SELECT fail_count, locked_until FROM share_locks WHERE slug = ?").bind(link.share.slug).first();
    expect(row).toEqual({ fail_count: 20, locked_until: now + 900 });
  });

  it("lists missing originals in 缺失文件.txt with X-Missing-Count, and answers 502 when all are missing", async () => {
    const { token, accountId } = await member();
    const kept = png(2, 2, 200);
    const a = await uploaded(token, kept, "留着");
    const b = await uploaded(token, pdf(), "丢了的说明");
    const link = await share(token, [a.id, b.id]);
    r2.objects.delete(`u/${accountId}/${b.id}/original`);

    for (const path of ["/cloud/export", `/s/${link.share.slug}/download.zip?key=${link.key}`]) {
      const response = await call(path, {}, path.startsWith("/cloud") ? token : undefined);
      expect(response.status).toBe(200);
      expect(response.headers.get("x-missing-count")).toBe("1");
      const entries = readZip(new Uint8Array(await response.arrayBuffer()));
      expect(entries.map((entry) => entry.name).sort()).toEqual(["留着.png", "缺失文件.txt"].sort());
      const report = new TextDecoder().decode(entries.find((entry) => entry.name === "缺失文件.txt").data);
      expect(report).toContain(`丢了的说明（id: ${b.id}）`);
      expect(report).not.toContain(a.id);
    }

    // Removed after the listing but before the read: still reported.
    const realGet = r2.get.bind(r2);
    r2.get = async (key) => (key.includes(a.id) ? null : realGet(key));
    const late = await call("/cloud/export", {}, token);
    r2.get = realGet;
    expect(late.headers.get("x-missing-count")).toBe("1");
    const lateEntries = readZip(new Uint8Array(await late.arrayBuffer()));
    expect(lateEntries.map((entry) => entry.name)).toEqual(["缺失文件.txt"]);
    expect(new TextDecoder().decode(lateEntries[0].data)).toContain(a.id);

    const complete = await call("/cloud/export", {}, token);
    expect(complete.headers.get("x-missing-count")).toBe("1");

    r2.objects.delete(`u/${accountId}/${a.id}/original`);
    const allMissing = await call("/cloud/export", {}, token);
    expect(allMissing.status).toBe(502);
    expect((await allMissing.json()).error).toBe("cloud_export_files_missing");
    const shareMissing = await call(`/s/${link.share.slug}/download.zip?key=${link.key}`);
    expect(shareMissing.status).toBe(502);
    expect((await shareMissing.json()).error).toBe("share_files_missing");
  });

  it("puts Bearer before ?key= in copy_for_ai, and turns off invocation logs in the wrangler config", async () => {
    const { token } = await member();
    const item = await uploaded(token);
    const created = await share(token, [item.id]);
    const text = created.copy_for_ai;
    expect(text.indexOf("Authorization: Bearer")).toBeGreaterThan(-1);
    expect(text.indexOf("Authorization: Bearer")).toBeLessThan(text.indexOf(`?key=${created.key}`));
    expect(text).toContain("10 分钟");
    const config = JSON.parse(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8")
      .split("\n").filter((line) => !line.trim().startsWith("//")).join("\n"));
    expect(config.observability.logs.invocation_logs).toBe(false);
    expect(config.observability.redact_query_string).toBe(true);
  });
});

describe("revision 3: share expiry values", () => {
  it("refuses expires_in names inherited from Object.prototype, and the share list keeps working", async () => {
    const { token } = await member("ttl-proto@example.com");
    const item = await uploaded(token);
    for (const value of ["toString", "constructor", "hasOwnProperty", "__proto__", "valueOf", "isPrototypeOf"]) {
      const response = await call("/cloud/shares", { method: "POST", body: JSON.stringify({ item_ids: [item.id], expires_in: value }) }, token);
      expect(response.status).toBe(400);
      expect((await response.json()).error).toBe("invalid_expires_in");
    }
    for (const value of [7, true, ["7d"], { "7d": 1 }, ""]) {
      const response = await call("/cloud/shares", { method: "POST", body: JSON.stringify({ item_ids: [item.id], expires_in: value }) }, token);
      expect(response.status).toBe(400);
    }
    expect(count("share_packages")).toBe(0);
    const listed = await call("/cloud/shares", {}, token);
    expect(listed.status).toBe(200);
    expect((await listed.json()).shares).toEqual([]);
  });

  it("lists a share whose stored expiry is not a number as expired instead of a 500, and its link stays closed", async () => {
    const { token } = await member("ttl-bad-row@example.com");
    const item = await uploaded(token);
    const good = await share(token, [item.id], { expires_in: "7d" });
    const bad = [];
    for (const stored of [`${now}function toString() { [native code] }`, "NaN", 1e300]) {
      const link = await share(token, [item.id], { expires_in: "1d" });
      env.DB.prepare("UPDATE share_packages SET expires_at = ? WHERE id = ?").bind(stored, link.share.id).run();
      bad.push(link);
    }
    const listed = await call("/cloud/shares", {}, token);
    expect(listed.status).toBe(200);
    const rows = (await listed.json()).shares;
    expect(rows).toHaveLength(4);
    for (const link of bad) {
      const row = rows.find((entry) => entry.id === link.share.id);
      expect(row.status).toBe("expired");
      expect(row.expires_at).toBeNull();
      expect((await call(`/s/${link.share.slug}/manifest.json?key=${link.key}`)).status).toBe(404);
    }
    expect(rows.find((entry) => entry.id === good.share.id).status).toBe("active");
    expect((await call(`/s/${good.share.slug}/manifest.json?key=${good.key}`)).status).toBe(200);
  });
});

describe("revision 3: cron resumes stuck deletions", () => {
  async function stuckDeletion(email) {
    const session = await member(email);
    const item = await uploaded(session.token);
    const subscription = activePaddleSubscription(session.accountId);
    env.DB.prepare("UPDATE subscriptions SET cancel_scheduled = 1 WHERE id = ?").bind(subscription).run();
    paddleSays(subscription, "active", "cancel");
    r2.failList = new Error("r2 down");
    const failed = await call("/account", { method: "DELETE" }, session.token);
    r2.failList = null;
    expect(failed.status).toBe(502);
    expect(cloudRow(session.accountId).deleting_at).toBe(now);
    return { ...session, item, subscription };
  }

  it("finishes a deletion left in deleting for over 24 hours: R2 emptied, then every row removed", async () => {
    const stuck = await stuckDeletion("stuck-delete@example.com");
    const bystander = await member("bystander@example.com");
    const kept = await uploaded(bystander.token);
    expect(r2.keysFor(stuck.accountId).length).toBeGreaterThan(0);

    // Under 24 hours: left alone.
    const early = await runScheduled(env, now + DAY - 1);
    expect(early.deletions_resumed).toBe(0);
    expect(count("accounts WHERE id = ?", stuck.accountId)).toBe(1);
    expect(r2.keysFor(stuck.accountId).length).toBeGreaterThan(0);

    const result = await runScheduled(env, now + DAY);
    expect(result.deletions_resumed).toBe(1);
    expect(result.failed).toBe(0);
    expect(r2.keysFor(stuck.accountId)).toHaveLength(0);
    for (const table of ["accounts WHERE id = ?", "cloud_items WHERE account_id = ?", "cloud_accounts WHERE account_id = ?",
      "sessions WHERE account_id = ?", "subscriptions WHERE account_id = ?"]) {
      expect(count(table, stuck.accountId)).toBe(0);
    }
    expect(count("deleted_paddle_subscriptions")).toBe(0);
    expect(count("auth_codes WHERE email = ?", "stuck-delete@example.com")).toBe(0);
    // Other accounts are untouched.
    expect(r2.objects.has(`u/${bystander.accountId}/${kept.id}/original`)).toBe(true);
    expect(count("cloud_items WHERE account_id = ?", bystander.accountId)).toBe(1);

    const again = await runScheduled(env, now + DAY + 60);
    expect(again.deletions_resumed).toBe(0);
  });

  it("keeps rows while any object is left, logs the failure, and finishes on a later run", async () => {
    const stuck = await stuckDeletion("stuck-leftover@example.com");
    const key = `u/${stuck.accountId}/${stuck.item.id}/original`;
    r2.keepOnDelete = (candidate) => candidate === key;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const first = await runScheduled(env, now + 2 * DAY);
    expect(first.deletions_resumed).toBe(0);
    expect(first.failed).toBeGreaterThanOrEqual(1);
    expect(errors.mock.calls.some(([line]) => String(line).includes("account_delete_resume_failed"))).toBe(true);
    expect(count("accounts WHERE id = ?", stuck.accountId)).toBe(1);
    expect(count("cloud_items WHERE account_id = ?", stuck.accountId)).toBe(1);
    expect(cloudRow(stuck.accountId).deleting_at).not.toBeNull();

    r2.keepOnDelete = null;
    env.DB.failBatch = (statements) => statements.some((statement) => /DELETE FROM accounts/.test(statement.sql));
    const second = await runScheduled(env, now + 2 * DAY + 60);
    expect(second.deletions_resumed).toBe(0);
    expect(r2.keysFor(stuck.accountId)).toHaveLength(0);
    expect(count("accounts WHERE id = ?", stuck.accountId)).toBe(1);

    env.DB.failBatch = null;
    const third = await runScheduled(env, now + 2 * DAY + 120);
    expect(third.deletions_resumed).toBe(1);
    expect(count("accounts WHERE id = ?", stuck.accountId)).toBe(0);
    expect(count("cloud_accounts WHERE account_id = ?", stuck.accountId)).toBe(0);
  });

  it("leaves stuck deletions alone without the R2 binding", async () => {
    const stuck = await stuckDeletion("stuck-nobucket@example.com");
    const result = await runScheduled({ ...env, SCROLL_CLOUD: undefined }, now + 2 * DAY);
    expect(result.deletions_resumed).toBe(0);
    expect(count("accounts WHERE id = ?", stuck.accountId)).toBe(1);
    expect(count("cloud_items WHERE account_id = ?", stuck.accountId)).toBe(1);
  });

  it("finishes at most 10 per run, oldest first, inside the D1 budget", async () => {
    const counted = countedEnv();
    for (let i = 0; i < 12; i += 1) {
      const id = `acct-del-${String(i).padStart(2, "0")}`;
      rawLapsedAccount(id, now + 30 * DAY);
      rawItem(id, `item-${i}`);
      env.DB.prepare("INSERT INTO cloud_accounts (account_id, quota_bytes, updated_at, deleting_at) VALUES (?, NULL, ?, ?)")
        .bind(id, START, START - (12 - i)).run();
    }
    const first = await runScheduled(counted.env, START + 2 * DAY);
    expect(first.deletions_resumed).toBe(10);
    expect(first.queries).toBe(counted.counter.n);
    expect(first.queries).toBeLessThan(1000);
    expect(count("accounts WHERE id LIKE 'acct-del-%'")).toBe(2);
    expect(count("accounts WHERE id IN ('acct-del-10', 'acct-del-11')")).toBe(2);
    const second = await runScheduled(env, START + 2 * DAY + 60);
    expect(second.deletions_resumed).toBe(2);
    expect(count("accounts WHERE id LIKE 'acct-del-%'")).toBe(0);
    expect(r2.objects.size).toBe(0);
  });
});

// ---- revision 4 ----

function markDeleting(accountId, at = now) {
  env.DB.prepare(
    `INSERT INTO cloud_accounts (account_id, quota_bytes, updated_at, deleting_at) VALUES (?, NULL, ?, ?)
     ON CONFLICT(account_id) DO UPDATE SET deleting_at = excluded.deleting_at`,
  ).bind(accountId, at, at).run();
}

/** customData: the checkout's custom_data (e.g. { account_id }), omitted by default. */
async function paddleSubscriptionCreated(email, subscriptionId, eventId, services = {}, customData = undefined) {
  const payload = JSON.stringify({
    event_id: eventId,
    event_type: "subscription.created",
    occurred_at: new Date(now * 1000).toISOString(),
    data: {
      id: subscriptionId, status: "active", customer_id: `ctm_${subscriptionId}`, customer: { email },
      items: [{ price: { id: "pri_test_monthly" } }],
      current_billing_period: { ends_at: new Date((now + 30 * DAY) * 1000).toISOString() },
      ...(customData ? { custom_data: customData } : {}),
    },
  });
  return call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await paddleSignature(payload) }, body: payload }, undefined, services);
}

/**
 * A Paddle stand-in that records every call. live(filter): what Paddle lists
 * right now (default: the shared stand-in, see paddleSays); listFails: the list call throws.
 * canceled stays empty: nothing on the server can cancel.
 */
function trackingPaddle({
  live = (filter) => paddle.listSubscriptions(filter), byId = (id) => paddle.getSubscription(id), listFails = false,
} = {}) {
  const canceled = [];
  const lists = [];
  const gets = [];
  return {
    canceled,
    lists,
    gets,
    async listSubscriptions(filter) { lists.push(filter); if (listFails) throw new Error("paddle down"); return live(filter); },
    async getSubscription(id) { gets.push(id); if (listFails) throw new Error("paddle down"); return byId(id); },
    async getCustomerEmail() { return null; },
    async createPortal() { return "https://example.invalid/portal"; },
  };
}

describe("revision 4: billing while the account is deleting", () => {
  it("answers checkout, checkout redeem, and Apple transactions with 409 account_deleting", async () => {
    const { token, accountId } = await login("deleting-billing@example.com");
    const early = await call("/billing/checkout", { method: "POST", body: JSON.stringify({ plan: "monthly" }) }, token);
    expect(early.status).toBe(200);
    const { ticket } = await early.json();
    markDeleting(accountId);

    const checkout = await call("/billing/checkout", { method: "POST", body: JSON.stringify({ plan: "yearly" }) }, token);
    expect(checkout.status).toBe(409);
    expect((await checkout.json()).error).toBe("account_deleting");
    const redeem = await call("/billing/checkout/redeem", { method: "POST", body: JSON.stringify({ ticket }) });
    expect(redeem.status).toBe(409);
    expect((await redeem.json()).error).toBe("account_deleting");
    expect(count("checkout_tickets WHERE account_id = ? AND used_at IS NOT NULL", accountId)).toBe(0);
    const apple = await call("/apple/transactions", { method: "POST", body: JSON.stringify({ signed_transaction: "x" }) }, token);
    expect(apple.status).toBe(409);
    expect((await apple.json()).error).toBe("account_deleting");
    expect(count("entitlements WHERE account_id = ? AND platform = 'ios'", accountId)).toBe(0);
  });

  it("a Paddle webhook linking a subscription to a deleting account writes nothing to it, waits for a person, 200 (revision 15)", async () => {
    const { token, accountId } = await login("deleting-webhook@example.com");
    await redeemedCheckout(token);
    markDeleting(accountId);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const client = trackingPaddle();
    const response = await paddleSubscriptionCreated("deleting-webhook@example.com", "sub_late", "evt_late", { paddleClient: client }, claimFor(accountId));
    expect(response.status).toBe(200);
    expect(client.canceled).toEqual([]);
    expect(errors.mock.calls.some(([line]) => String(line).includes("paddle_event_for_deleting_account"))).toBe(true);
    expect(env.DB.prepare("SELECT reason FROM paddle_unattributed WHERE subscription_id = 'sub_late'").first().reason).toBe("account_deleting");
    expect(count("subscriptions WHERE id = 'sub_late'")).toBe(0);
    expect(count("checkout_tickets WHERE account_id = ? AND subscription_id IS NOT NULL", accountId)).toBe(0);
    expect(count("deleted_paddle_subscriptions")).toBe(0);
    // No membership is granted to the account being deleted.
    const account = env.DB.prepare("SELECT plan, paddle_customer_id FROM accounts WHERE id = ?").bind(accountId).first();
    expect(account).toEqual({ plan: "free", paddle_customer_id: null });
    expect(count("entitlements WHERE account_id = ? AND plan = 'member'", accountId)).toBe(0);
  });

  it("a deletion marked over a subscription that still bills (a mark from before revision 15) stops with 409, in the cron too, until it is canceled", async () => {
    const { token, accountId } = await member("late-sub@example.com");
    await uploaded(token);
    markDeleting(accountId);
    activePaddleSubscription(accountId, "sub_second");
    const client = trackingPaddle();
    const blocked = await call("/account", { method: "DELETE" }, token, { paddleClient: client });
    expect(blocked.status).toBe(409);
    expect((await blocked.json()).error).toBe("subscription_active");
    expect(count("accounts WHERE id = ?", accountId)).toBe(1);
    expect(r2.keysFor(accountId).length).toBeGreaterThan(0);

    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const stuck = await runScheduled(env, now + DAY);
    expect(stuck.deletions_resumed).toBe(0);
    expect(errors.mock.calls.some(([line]) => String(line).includes("subscription_active"))).toBe(true);
    expect(count("accounts WHERE id = ?", accountId)).toBe(1);
    expect(r2.keysFor(accountId).length).toBeGreaterThan(0);

    env.DB.prepare("UPDATE subscriptions SET status = 'canceled' WHERE id = 'sub_second'").run();
    paddleSays("sub_second", "canceled", null, paddleCustomerOf("sub_second"));
    const done = await runScheduled(env, now + DAY + 60);
    expect(done.deletions_resumed).toBe(1);
    expect(client.canceled).toEqual([]);
    expect(count("accounts WHERE id = ?", accountId)).toBe(0);
    expect(count("deleted_paddle_subscriptions")).toBe(0);
  });
});

describe("revision 4: in-flight uploads outlive account deletion", () => {
  it("upload paused, account deleted (200), bytes land, compensation fails, R2 recovers, the cron reclaims the object", async () => {
    const { token, accountId } = await member("inflight@example.com");
    let release;
    let paused;
    const reachedPut = new Promise((resolve) => { paused = resolve; });
    r2.beforePut = () => { paused(); return new Promise((resolve) => { release = resolve; }); };
    const uploading = upload(token, png());
    await reachedPut;
    r2.beforePut = null;

    const deleted = await call("/account", { method: "DELETE" }, token);
    expect(deleted.status).toBe(200);
    expect(count("accounts WHERE id = ?", accountId)).toBe(0);
    expect(count("pending_uploads WHERE account_id = ?", accountId)).toBe(1);

    r2.failDeleteFor = `u/${accountId}/`;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    release();
    const response = await uploading;
    expect(response.status).toBe(409);
    expect(r2.keysFor(accountId)).toHaveLength(1);
    expect(count("pending_uploads WHERE account_id = ?", accountId)).toBe(1);
    expect(count("cloud_items WHERE account_id = ?", accountId)).toBe(0);

    // R2 still failing: the cron keeps the pending row.
    const failedRun = await runScheduled(env, now + DAY);
    expect(failedRun.reclaimed).toBe(0);
    expect(errors.mock.calls.some(([line]) => String(line).includes("cloud_pending_object_delete_failed"))).toBe(true);
    expect(count("pending_uploads WHERE account_id = ?", accountId)).toBe(1);

    r2.failDeleteFor = null;
    const run = await runScheduled(env, now + DAY + 60);
    expect(run.reclaimed).toBe(1);
    expect(r2.keysFor(accountId)).toHaveLength(0);
    expect(count("pending_uploads")).toBe(0);
  });

  it("keeps pending rows through the account deletion batch and the cleanup batch", async () => {
    const { token, accountId } = await member("pending-kept@example.com");
    env.DB.prepare("INSERT INTO pending_uploads (item_id, account_id, object_key, created_at) VALUES (?, ?, ?, ?)")
      .bind("p1", accountId, `u/${accountId}/p1/original`, now).run();
    expect((await call("/account", { method: "DELETE" }, token)).status).toBe(200);
    expect(count("pending_uploads WHERE item_id = 'p1'")).toBe(1);

    const lapsed = await member("pending-kept-lapsed@example.com", START + DAY);
    await uploaded(lapsed.token);
    now = START + 32 * DAY;
    const p2 = `u/${lapsed.accountId}/p2/original`;
    r2.objects.set(p2, { bytes: new Uint8Array([1]), httpMetadata: {} });
    env.DB.prepare("INSERT INTO pending_uploads (item_id, account_id, object_key, created_at) VALUES (?, ?, ?, ?)")
      .bind("p2", lapsed.accountId, p2, now).run();
    // Revision 19: the cleanup leaves pending uploads to the reclaim (24 hours), which removes object and row.
    expect((await runScheduled(env, now)).purged).toBe(0);
    expect(r2.objects.has(p2)).toBe(true);
    expect(count("pending_uploads WHERE item_id = 'p2'")).toBe(1);
    expect((await runScheduled(env, now + DAY)).reclaimed).toBe(1);
    expect(r2.objects.has(p2)).toBe(false);
    expect(count("pending_uploads WHERE item_id = 'p2'")).toBe(0);
    expect((await runScheduled(env, now + 7 * DAY)).purged).toBe(1);
    expect(count("cloud_items WHERE account_id = ?", lapsed.accountId)).toBe(0);
  });
});

describe("revision 4: renewal racing a started cleanup", () => {
  async function lapsedWithShare(email) {
    const session = await member(email, START + DAY);
    const item = await uploaded(session.token);
    const link = await share(session.token, [item.id], { expires_in: "30d" });
    return { ...session, item, link, graceEnds: START + DAY + 30 * DAY };
  }

  async function renewByPaddle(accountId, eventId) {
    const subscription = activePaddleSubscription(accountId, `sub_${eventId}`);
    const payload = JSON.stringify({
      event_id: eventId,
      event_type: "transaction.completed",
      occurred_at: new Date((now + 1) * 1000).toISOString(),
      data: {
        id: `txn_${eventId}`, subscription_id: subscription, customer_id: "ctm_renew",
        items: [{ price: { id: "pri_test_monthly" } }],
        billing_period: { ends_at: new Date((now + 30 * DAY) * 1000).toISOString() },
      },
    });
    const response = await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await paddleSignature(payload) }, body: payload });
    expect(response.status).toBe(200);
  }

  it("revision 18 (revision 19: the batch comes back): a renewal while the originals are being deleted stops the purge and restores the whole batch", async () => {
    const lapsed = await lapsedWithShare("renew-during-delete@example.com");
    now = lapsed.graceEnds + 1;
    let renewed = false;
    const bucket = Object.create(r2);
    bucket.delete = async (keys) => {
      if (!renewed) {
        renewed = true;
        await renewByPaddle(lapsed.accountId, "evt_mid_purge");
        expect((await call("/me", {}, lapsed.token)).status).toBe(200);
        // The webhook batch cleared the claim and the start.
        expect(cloudRow(lapsed.accountId)).toMatchObject({ purge_claimed_at: null, purge_started_at: null, purge_aborted_at: now });
      }
      return r2.delete(keys);
    };
    vi.spyOn(console, "error").mockImplementation(() => {});
    const before = r2.objects.get(`u/${lapsed.accountId}/${lapsed.item.id}/original`).bytes.slice();
    const result = await runScheduled({ ...env, SCROLL_CLOUD: bucket }, now);
    expect(renewed).toBe(true);
    expect(result.purged).toBe(0);
    expect(r2.objects.get(`u/${lapsed.accountId}/${lapsed.item.id}/original`).bytes).toEqual(before);
    expect(r2.trashKeysFor(lapsed.accountId)).toHaveLength(0);
    expect(count("cloud_items WHERE account_id = ? AND trashed_at IS NULL", lapsed.accountId)).toBe(1);
    const list = await call("/cloud/items", {}, lapsed.token);
    expect(list.status).toBe(200);
    expect((await list.json()).items.map((item) => item.id)).toEqual([lapsed.item.id]);
    expect(count("share_items")).toBe(1);
    expect(count("share_packages WHERE account_id = ?", lapsed.accountId)).toBe(1);
    expect(cloudRow(lapsed.accountId).purge_started_at).toBeNull();
    // Renewed: uploads work again.
    expect((await upload(lapsed.token, png())).status).toBe(201);
  });

  it("revision 18: a purge that fails after the start is aborted by a renewal and the originals stay", async () => {
    const lapsed = await lapsedWithShare("resume-started@example.com");
    now = lapsed.graceEnds + 1;
    r2.failDeleteFor = `u/${lapsed.accountId}/`;
    vi.spyOn(console, "error").mockImplementation(() => {});
    const first = await runScheduled(env, now);
    expect(first.purged).toBe(0);
    expect(cloudRow(lapsed.accountId).purge_started_at).toBe(now);
    expect(cloudRow(lapsed.accountId).purge_claimed_at).toBeNull();
    r2.failDeleteFor = null;

    makeDesktopMember(lapsed.accountId, now + 30 * DAY);
    expect((await call("/me", {}, lapsed.token)).status).toBe(200);
    expect(cloudRow(lapsed.accountId)).toMatchObject({ purge_started_at: null, purge_claimed_at: null, purge_aborted_at: now });

    now += 60;
    const second = await runScheduled(env, now);
    expect(second.purged).toBe(0);
    expect(r2.objects.has(`u/${lapsed.accountId}/${lapsed.item.id}/original`)).toBe(true);
    expect(count("cloud_items WHERE account_id = ?", lapsed.accountId)).toBe(1);
    expect(count("share_packages WHERE account_id = ?", lapsed.accountId)).toBe(1);
    expect((await upload(lapsed.token, png())).status).toBe(201);
  });
});

describe("revision 4: one migration from an empty database", () => {
  it("applies 0001–0006 to an empty database with the final cloud structure, and nothing is dropped", () => {
    const names = readdirSync(new URL("../migrations", import.meta.url)).filter((name) => name.endsWith(".sql")).sort();
    expect(names.at(-1)).toBe("0006_cloud_share.sql");
    expect(names.some((name) => name.startsWith("0007"))).toBe(false);
    const sql = readFileSync(new URL("../migrations/0006_cloud_share.sql", import.meta.url), "utf8");
    expect(/\bDROP\b/i.test(sql.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n"))).toBe(false);
    const fresh = new DatabaseSync(":memory:");
    for (const name of names) fresh.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), "utf8"));
    const columns = (table) => fresh.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name);
    expect(columns("cloud_accounts")).toEqual(expect.arrayContaining(["deleting_at", "purge_claimed_at", "purge_started_at"]));
    expect(columns("pending_uploads")).toEqual(["item_id", "account_id", "object_key", "created_at", "reclaim_started_at", "version"]);
    expect(columns("share_locks")).toEqual(["slug", "ip_hash", "locked_until", "fail_count", "window_started_at"]);
    const lockKey = fresh.prepare("PRAGMA table_info(share_locks)").all().filter((column) => column.pk > 0).map((column) => column.name);
    expect(lockKey).toEqual(["slug", "ip_hash"]);
    expect(columns("cloud_maintenance_state")).toEqual(["name", "value", "updated_at"]);
    expect(columns("account_paddle_customers")).toEqual(["account_id", "customer_id", "first_seen_at", "account_deleted_at"]);
    expect(columns("checkout_tickets")).toEqual(expect.arrayContaining(["subscription_id", "ticket_id"]));
    expect(fresh.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'share_key_failures'").get()).toBeUndefined();
  });
});

describe("revision 4: upload booking and share creation races", () => {
  it("a booking that loses the quota race keeps its pending row while the object delete fails, and the cron finishes it", async () => {
    const { token, accountId } = await member("quota-race@example.com");
    r2.onPut = async () => {
      setQuota(accountId, 10);
      r2.failDeleteFor = `u/${accountId}/`;
    };
    const response = await upload(token, png());
    expect(response.status).toBe(413);
    expect(r2.keysFor(accountId)).toHaveLength(1);
    expect(count("pending_uploads WHERE account_id = ?", accountId)).toBe(1);
    expect(count("cloud_items WHERE account_id = ?", accountId)).toBe(0);
    r2.onPut = null;
    r2.failDeleteFor = null;
    expect((await runScheduled(env, now + DAY)).reclaimed).toBe(1);
    expect(r2.keysFor(accountId)).toHaveLength(0);
    expect(count("pending_uploads")).toBe(0);
  });

  it("refuses with 409 a booking whose pending row the reclaim took or removed during the put, and drops the object", async () => {
    const { token, accountId } = await member("reclaim-race@example.com");
    r2.onPut = async () => {
      env.DB.prepare("UPDATE pending_uploads SET reclaim_started_at = ? WHERE account_id = ?").bind(now, accountId).run();
    };
    const taken = await upload(token, png());
    expect(taken.status).toBe(409);
    expect((await taken.json()).error).toBe("cloud_upload_expired");
    expect(r2.keysFor(accountId)).toHaveLength(0);
    expect(count("cloud_items WHERE account_id = ?", accountId)).toBe(0);
    env.DB.prepare("DELETE FROM pending_uploads").run();

    r2.onPut = async () => { env.DB.prepare("DELETE FROM pending_uploads WHERE account_id = ?").bind(accountId).run(); };
    const removed = await upload(token, png());
    expect(removed.status).toBe(409);
    expect((await removed.json()).error).toBe("cloud_upload_expired");
    expect(r2.keysFor(accountId)).toHaveLength(0);
    expect(count("cloud_items WHERE account_id = ?", accountId)).toBe(0);
  });

  it("checks deleting again inside the share batch: a share racing the deletion mark gets 409 and writes nothing", async () => {
    const { token, accountId } = await member("share-race@example.com");
    const item = await uploaded(token);
    const hooked = hookedEnv((sql) => sql.startsWith("SELECT id, title FROM cloud_items"), () => markDeleting(accountId));
    const response = await handleRequest(
      request("/cloud/shares", { method: "POST", body: JSON.stringify({ item_ids: [item.id] }) }, token), hooked, () => now, { emailSender, paddleClient: paddle },
    );
    expect(response.status).toBe(409);
    expect((await response.json()).error).toBe("cloud_account_frozen");
    expect(count("share_packages")).toBe(0);
    expect(count("share_items")).toBe(0);
  });
});

describe("revision 4: MCP request checks", () => {
  async function rawMcp(body, headers = {}) {
    const response = await call("/mcp", { method: "POST", body: JSON.stringify(body), headers: { accept: "application/json, text/event-stream", ...headers } });
    return { status: response.status, body: response.status === 202 ? null : await response.json() };
  }

  it("refuses a request without an id or with an id that is not a string or number", async () => {
    for (const id of [undefined, null, { a: 1 }, true, [1]]) {
      const { status, body } = await rawMcp({ jsonrpc: "2.0", id, method: "tools/list" });
      expect(status).toBe(400);
      expect(body.error.code).toBe(-32600);
      expect(body.id).toBeNull();
    }
    expect((await rawMcp({ jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
    const ok = await rawMcp({ jsonrpc: "2.0", id: "abc", method: "ping" });
    expect(ok.status).toBe(200);
    expect(ok.body.id).toBe("abc");
  });

  it("requires protocolVersion on initialize and refuses an unknown MCP-Protocol-Version header", async () => {
    for (const params of [{}, { protocolVersion: 20250618 }, { protocolVersion: "" }]) {
      const { status, body } = await rawMcp({ jsonrpc: "2.0", id: 1, method: "initialize", params });
      expect(status).toBe(200);
      expect(body.error.code).toBe(-32602);
    }
    const unknown = await rawMcp({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } });
    expect(unknown.body.result.protocolVersion).toBe("2025-06-18");
    const badHeader = await rawMcp({ jsonrpc: "2.0", id: 3, method: "tools/list" }, { "MCP-Protocol-Version": "1999-01-01" });
    expect(badHeader.status).toBe(400);
    expect(badHeader.body.error.code).toBe(-32600);
    const goodHeader = await rawMcp({ jsonrpc: "2.0", id: 4, method: "tools/list" }, { "MCP-Protocol-Version": "2025-03-26" });
    expect(goodHeader.status).toBe(200);
    expect(goodHeader.body.result.tools).toHaveLength(2);
  });
});

// ---- revision 5 ----

function paddleEventPayload(eventId, eventType, data) {
  return JSON.stringify({
    event_id: eventId,
    event_type: eventType,
    occurred_at: new Date(now * 1000).toISOString(),
    data: {
      items: [{ price: { id: "pri_test_monthly" } }],
      current_billing_period: { ends_at: new Date((now + 30 * DAY) * 1000).toISOString() },
      ...data,
    },
  });
}

async function sendPaddle(payload, services = {}, targetEnv = env) {
  mirrorAtPaddle(payload);
  const init = { method: "POST", headers: { "Paddle-Signature": await paddleSignature(payload) }, body: payload };
  return handleRequest(request("/paddle/webhook", init), targetEnv, () => now, { emailSender, paddleClient: paddle, ...services });
}

/** The custom_data of each account's latest redeemed checkout, as the pricing page hands it to Paddle. */
const lastCustomData = new Map();

/** Redeems a new checkout; returns its custom_data ({ account_id, ticket_id }). */
async function redeemedCheckout(token) {
  const checkout = await (await call("/billing/checkout", { method: "POST", body: JSON.stringify({ plan: "monthly" }) }, token)).json();
  const redeemed = await call("/billing/checkout/redeem", { method: "POST", body: JSON.stringify({ ticket: checkout.ticket }) });
  expect(redeemed.status).toBe(200);
  const customData = (await redeemed.json()).custom_data;
  expect(customData).toEqual({ account_id: checkout.custom_data.account_id, ticket_id: checkout.custom_data.ticket_id });
  lastCustomData.set(customData.account_id, customData);
  return customData;
}

/** custom_data a Paddle event carries for this account: its latest redeemed checkout's, else account_id alone. */
function claimFor(accountId) {
  return lastCustomData.get(accountId) ?? { account_id: accountId };
}

function unattributed(subscriptionId) {
  return env.DB.prepare(
    `SELECT customer_id, email, price_id, status, first_seen_at, last_seen_at, event_id
       FROM paddle_unattributed WHERE subscription_id = ?`,
  ).bind(subscriptionId).first();
}

function tombstone(subscriptionId) {
  return env.DB.prepare("SELECT account_id FROM deleted_paddle_subscriptions WHERE subscription_id = ?")
    .bind(subscriptionId).first();
}

describe("revision 5: subscriptions no account can take wait for a person (revision 15: never canceled)", () => {
  it("a redeemed checkout whose subscription has not landed yet: 409 checkout_pending, nothing removed; once it lands and bills, 409 subscription_active (revision 16, codex review 13 case 1)", async () => {
    const email = "r5-during@example.com";
    const { token, accountId } = await member(email);
    const item = await uploaded(token);
    const customData = await redeemedCheckout(token);
    const client = trackingPaddle();
    const pending = await call("/account", { method: "DELETE" }, token, { paddleClient: client });
    expect(pending.status).toBe(409);
    expect(await pending.json()).toEqual({ error: "checkout_pending", message: "付款正在处理，请稍后再试" });
    expect(cloudRow(accountId)).toBeNull();
    expect(r2.objects.has(`u/${accountId}/${item.id}/original`)).toBe(true);
    expect(count("accounts WHERE id = ?", accountId)).toBe(1);

    // The late webhook lands on the live account, binds the ticket, and Paddle bills it.
    now += 5;
    const payload = paddleEventPayload("evt_r5_during", "subscription.created", {
      id: "sub_r5_during", status: "active", customer_id: "ctm_r5_during", customer: { email }, custom_data: customData,
    });
    expect((await sendPaddle(payload)).status).toBe(200);
    expect(env.DB.prepare("SELECT account_id, attribution FROM subscriptions WHERE id = 'sub_r5_during'").first())
      .toEqual({ account_id: accountId, attribution: "hard" });
    now += 5;
    const billing = await call("/account", { method: "DELETE" }, token, { paddleClient: client });
    expect(billing.status).toBe(409);
    expect((await billing.json()).error).toBe("subscription_active");
    expect(client.canceled).toEqual([]);
    expect(count("accounts WHERE id = ?", accountId)).toBe(1);
    expect(r2.objects.has(`u/${accountId}/${item.id}/original`)).toBe(true);
  });

  it("first webhook after the deletion finished: account and ticket gone, custom_data alone cancels nothing, waits for a person (revision 12)", async () => {
    const email = "r5-after@example.com";
    const { token, accountId } = await login(email);
    await redeemedCheckout(token);
    // An abandoned checkout stops the deletion for 24 hours only.
    now += DAY + 1;
    expect((await call("/account", { method: "DELETE" }, token)).status).toBe(200);
    expect(count("accounts WHERE id = ?", accountId)).toBe(0);
    expect(count("checkout_tickets WHERE account_id = ?", accountId)).toBe(0);

    vi.spyOn(console, "warn").mockImplementation(() => {});
    const transaction = paddleEventPayload("evt_r5_after_txn", "transaction.completed", {
      id: "txn_r5_after", subscription_id: "sub_r5_after", status: "completed", customer_id: "ctm_r5_after",
      customer: { email }, custom_data: claimFor(accountId),
      billing_period: { ends_at: new Date((now + 30 * DAY) * 1000).toISOString() },
    });
    const up = trackingPaddle();
    expect((await sendPaddle(transaction, { paddleClient: up })).status).toBe(200);
    expect(up.canceled).toEqual([]);
    expect(tombstone("sub_r5_after")).toBeNull();
    expect(unattributed("sub_r5_after").customer_id).toBe("ctm_r5_after");
    expect(count("accounts WHERE email = ?", email)).toBe(0);
    await runScheduled(env, now + 60, { paddleClient: up });
    expect(up.canceled).toEqual([]);

    const later = trackingPaddle();
    const updated = paddleEventPayload("evt_r5_after_upd", "subscription.updated", {
      id: "sub_r5_after", status: "active", customer_id: "ctm_r5_after", customer: { email }, custom_data: claimFor(accountId),
    });
    expect((await sendPaddle(updated, { paddleClient: later })).status).toBe(200);
    expect(later.canceled).toEqual([]);
  });

});

describe("revision 5: pending uploads are reclaimed only after 24 hours", () => {
  it("cron runs before the bytes land: the row stays, the late booking fails, the object is reclaimed after 24 hours", async () => {
    const { token, accountId } = await member("r5-pending@example.com");
    let release;
    let paused;
    const reachedPut = new Promise((resolve) => { paused = resolve; });
    r2.beforePut = () => { paused(); return new Promise((resolve) => { release = resolve; }); };
    const uploading = upload(token, png());
    await reachedPut;
    r2.beforePut = null;
    expect((await call("/account", { method: "DELETE" }, token)).status).toBe(200);

    // Two hours later the object has not landed. The row is younger than 24 hours, so the cron keeps it.
    const early = await runScheduled(env, now + 2 * 3600);
    expect(early.reclaimed).toBe(0);
    expect(count("pending_uploads WHERE account_id = ?", accountId)).toBe(1);

    r2.failDeleteFor = `u/${accountId}/`;
    vi.spyOn(console, "error").mockImplementation(() => {});
    release();
    expect((await uploading).status).toBe(409);
    expect(r2.keysFor(accountId)).toHaveLength(1);
    expect(count("pending_uploads WHERE account_id = ?", accountId)).toBe(1);

    r2.failDeleteFor = null;
    const run = await runScheduled(env, now + DAY + 60);
    expect(run.reclaimed).toBe(1);
    expect(r2.keysFor(accountId)).toHaveLength(0);
    expect(count("pending_uploads")).toBe(0);
  });

  it("checks with HEAD first: an absent object needs no delete; a present one is deleted before its row goes", async () => {
    const accountId = "r5-head";
    const insert = env.DB.prepare("INSERT INTO pending_uploads (item_id, account_id, object_key, created_at) VALUES (?, ?, ?, ?)");
    insert.bind("absent", accountId, `u/${accountId}/absent/original`, now - DAY).run();
    insert.bind("present", accountId, `u/${accountId}/present/original`, now - DAY).run();
    r2.objects.set(`u/${accountId}/present/original`, { bytes: new Uint8Array([1]), httpMetadata: {} });
    r2.failDeleteFor = `u/${accountId}/`;
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await runScheduled(env, now)).reclaimed).toBe(1);
    expect(env.DB.prepare("SELECT item_id FROM pending_uploads").all().results).toEqual([{ item_id: "present" }]);
    r2.failDeleteFor = null;
    expect((await runScheduled(env, now + 60)).reclaimed).toBe(1);
    expect(r2.objects.size).toBe(0);
    expect(count("pending_uploads")).toBe(0);
  });

  it("an upload whose row the reclaim removed records its key again when its own delete fails", async () => {
    const { token, accountId } = await member("r5-rerecord@example.com");
    r2.onPut = async () => {
      env.DB.prepare("DELETE FROM pending_uploads WHERE account_id = ?").bind(accountId).run();
      r2.failDeleteFor = `u/${accountId}/`;
    };
    const response = await upload(token, png());
    expect(response.status).toBe(409);
    expect((await response.json()).error).toBe("cloud_upload_expired");
    expect(r2.keysFor(accountId)).toHaveLength(1);
    expect(count("pending_uploads WHERE account_id = ?", accountId)).toBe(1);
    r2.onPut = null;
    r2.failDeleteFor = null;
    expect((await runScheduled(env, now + DAY)).reclaimed).toBe(1);
    expect(r2.keysFor(accountId)).toHaveLength(0);
  });
});

describe("revision 6", () => {
  it("cron HEAD sees no object, the upload lands, its delete fails, it records the key again: the cron keeps the row", async () => {
    const { token, accountId } = await member("r6-version@example.com");
    let release;
    let paused;
    const reachedPut = new Promise((resolve) => { paused = resolve; });
    r2.beforePut = () => { paused(); return new Promise((resolve) => { release = resolve; }); };
    const uploading = upload(token, png());
    await reachedPut;
    r2.beforePut = null;
    expect((await call("/account", { method: "DELETE" }, token)).status).toBe(200);

    // 24 hours later the cron reads the row and asks R2: the object has not landed yet.
    // Right then the bytes land, the booking is refused, and the upload's own delete fails.
    vi.spyOn(console, "error").mockImplementation(() => {});
    let uploadResult;
    const head = r2.head.bind(r2);
    r2.head = async (key) => {
      const answer = await head(key);
      r2.head = head;
      r2.failDeleteFor = `u/${accountId}/`;
      release();
      uploadResult = await uploading;
      return answer;
    };
    const raced = await runScheduled(env, now + DAY + 60);
    r2.head = head;
    expect(uploadResult.status).toBe(409);
    expect(raced.reclaimed).toBe(0);
    expect(r2.keysFor(accountId)).toHaveLength(1);
    expect(env.DB.prepare("SELECT version FROM pending_uploads WHERE account_id = ?").bind(accountId).first()).toEqual({ version: 1 });

    // R2 recovers. The row carries the upload's request time, already past 24 hours, so the next run removes object and row.
    r2.failDeleteFor = null;
    expect((await runScheduled(env, now + DAY + 120)).reclaimed).toBe(1);
    expect(r2.keysFor(accountId)).toHaveLength(0);
    expect(count("pending_uploads")).toBe(0);
  });

  it("a started purge with a permanent link and a renewal: list usage and /cloud/usage show nothing either", async () => {
    const session = await member("r6-usage@example.com", START + DAY);
    const item = await uploaded(session.token);
    const link = await share(session.token, [item.id], { expires_in: "never" });
    now = START + DAY + 30 * DAY + 1;
    const startedAt = now;
    vi.spyOn(console, "error").mockImplementation(() => {});
    // Revision 19: stage one to trash; the final batch comes with stage two, 7 days later.
    expect((await runScheduled(env, now)).purged).toBe(0);
    now += 7 * DAY;
    env.DB.failBatch = (statements) => statements.some((statement) => String(statement.sql).includes("DELETE FROM share_packages WHERE account_id = ?1 AND"));
    expect((await runScheduled(env, now)).purged).toBe(0);
    env.DB.failBatch = null;
    expect(cloudRow(session.accountId).purge_started_at).toBe(startedAt);
    // Revision 18: an item's row goes right after its objects, in the R2 batch, not in the final batch.
    expect(count("cloud_items WHERE account_id = ?", session.accountId)).toBe(0);
    expect(count("share_packages WHERE id = ? AND expires_at IS NULL", link.share.id)).toBe(1);

    makeDesktopMember(session.accountId, now + 30 * DAY);
    const list = await (await call("/cloud/items", {}, session.token)).json();
    expect(list.items).toEqual([]);
    expect(list.usage).toMatchObject({ used_bytes: 0, item_count: 0 });
    const usage = await call("/cloud/usage", {}, session.token);
    expect(usage.status).toBe(200);
    expect(await usage.json()).toMatchObject({ used_bytes: 0, item_count: 0 });
    expect((await call(`/s/${link.share.slug}/manifest.json`, { headers: { Authorization: `Bearer ${link.key}` } })).status).toBe(404);

    // Revision 18: a member again, so the started purge is aborted instead of finished.
    expect((await runScheduled(env, now + 60)).purged).toBe(0);
    expect(cloudRow(session.accountId)).toMatchObject({ purge_started_at: null, purge_claimed_at: null, purge_aborted_at: now + 60 });
    expect((await upload(session.token, png())).status).toBe(201);
    const after = await (await call("/cloud/usage", {}, session.token)).json();
    expect(after).toMatchObject({ used_bytes: 64, item_count: 1 });
  });
});

describe("revision 5: reads during a started purge", () => {
  it("R2 emptied, the D1 batch fails, a renewal arrives: list, download, export, and every share door show nothing", async () => {
    const session = await member("r5-hidden@example.com", START + DAY);
    const item = await uploaded(session.token);
    const link = await share(session.token, [item.id], { expires_in: "30d" });
    now = START + DAY + 30 * DAY + 1;
    const startedAt = now;
    vi.spyOn(console, "error").mockImplementation(() => {});
    // Revision 19: stage one to trash; the final batch comes with stage two, 7 days later.
    expect((await runScheduled(env, now)).purged).toBe(0);
    now += 7 * DAY;
    env.DB.failBatch = (statements) => statements.some((statement) => String(statement.sql).includes("DELETE FROM share_packages WHERE account_id = ?1 AND"));
    expect((await runScheduled(env, now)).purged).toBe(0);
    env.DB.failBatch = null;
    expect(r2.keysFor(session.accountId)).toHaveLength(0);
    expect(r2.trashKeysFor(session.accountId)).toHaveLength(0);
    expect(cloudRow(session.accountId).purge_started_at).toBe(startedAt);
    // Revision 18: the item's row went with its objects.
    expect(count("cloud_items WHERE account_id = ?", session.accountId)).toBe(0);

    makeDesktopMember(session.accountId, now + 30 * DAY);
    const list = await call("/cloud/items", {}, session.token);
    expect(list.status).toBe(200);
    expect((await list.json()).items).toEqual([]);
    expect((await call(`/cloud/items/${item.id}/download`, {}, session.token)).status).toBe(404);
    const exported = await call("/cloud/export", {}, session.token);
    expect(exported.headers.get("x-missing-count") ?? "0").toBe("0");
    const shares = await (await call("/cloud/shares", {}, session.token)).json();
    expect(shares.shares).toEqual([]);
    const bearer = { headers: { Authorization: `Bearer ${link.key}` } };
    const slug = link.share.slug;
    expect((await call(`/s/${slug}/manifest.json`, bearer)).status).toBe(404);
    expect((await call(`/s/${slug}`, bearer)).status).toBe(404);
    expect((await call(`/s/${slug}/items/${item.id}`, bearer)).status).toBe(404);
    expect((await call(`/s/${slug}/download.zip`, bearer)).status).toBe(404);
    const mcp = await mcpCall("tools/call", { name: "get_share_manifest", arguments: { url_or_slug: slug, key: link.key } });
    expect(mcp.result.isError).toBe(true);

    // Revision 18: the next run sees a member and aborts the purge; the account reads normally again.
    expect((await runScheduled(env, now + 60)).purged).toBe(0);
    expect(count("cloud_items WHERE account_id = ?", session.accountId)).toBe(0);
    expect(cloudRow(session.accountId)).toMatchObject({ purge_started_at: null, purge_aborted_at: now + 60 });
    expect((await upload(session.token, png())).status).toBe(201);
    expect((await (await call("/cloud/items", {}, session.token)).json()).items).toHaveLength(1);
  });
});

describe("revision 5: checkout writes check deleting in the same statement", () => {
  const afterDeletingCheck = (accountId) => hookedEnv(
    (sql) => sql.includes("SELECT 1 AS deleting FROM cloud_accounts"),
    async () => markDeleting(accountId),
  );

  it("a deletion mark written after the checkout's check still stops the ticket (409, no row)", async () => {
    const { token, accountId } = await login("r5-checkout@example.com");
    const response = await handleRequest(
      request("/billing/checkout", { method: "POST", body: JSON.stringify({ plan: "monthly" }) }, token),
      afterDeletingCheck(accountId), () => now, { emailSender, paddleClient: paddle });
    expect(response.status).toBe(409);
    expect((await response.json()).error).toBe("account_deleting");
    expect(count("checkout_tickets WHERE account_id = ?", accountId)).toBe(0);
  });

  it("a deletion mark written after the redeem's check still stops the redeem (409, ticket unused)", async () => {
    const { token, accountId } = await login("r5-redeem@example.com");
    const { ticket } = await (await call("/billing/checkout", { method: "POST", body: JSON.stringify({ plan: "monthly" }) }, token)).json();
    const response = await handleRequest(
      request("/billing/checkout/redeem", { method: "POST", body: JSON.stringify({ ticket }) }),
      afterDeletingCheck(accountId), () => now, { emailSender, paddleClient: paddle });
    expect(response.status).toBe(409);
    expect((await response.json()).error).toBe("account_deleting");
    expect(count("checkout_tickets WHERE account_id = ? AND used_at IS NOT NULL", accountId)).toBe(0);
  });
});

describe("revision 5: MCP version header before notifications", () => {
  it("refuses a notification that carries an unknown MCP-Protocol-Version", async () => {
    const send = async (headers) => {
      const response = await call("/mcp", {
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        headers: { accept: "application/json, text/event-stream", ...headers },
      });
      return { status: response.status, body: response.status === 202 ? null : await response.json() };
    };
    const bad = await send({ "MCP-Protocol-Version": "1999-01-01" });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe(-32600);
    expect(bad.body.id).toBeNull();
    expect((await send({ "MCP-Protocol-Version": "2025-06-18" })).status).toBe(202);
    expect((await send({})).status).toBe(202);
  });
});

describe("revision 7: cancels decided before email fallback and price", () => {
  it("same email signs up again: an event naming the old account cancels nothing, waits for a person and grants the new account nothing (revision 12)", async () => {
    const email = "r7-again@example.com";
    const old = await login(email);
    await redeemedCheckout(old.token);
    // An abandoned checkout stops the deletion for 24 hours only.
    now += DAY + 1;
    expect((await call("/account", { method: "DELETE" }, old.token)).status).toBe(200);
    const fresh = await login(email);
    expect(fresh.accountId).not.toBe(old.accountId);

    vi.spyOn(console, "warn").mockImplementation(() => {});
    const payload = paddleEventPayload("evt_r7_again", "subscription.created", {
      id: "sub_r7_again", status: "active", customer_id: "ctm_r7_again", customer: { email }, custom_data: claimFor(old.accountId),
    });
    const up = trackingPaddle();
    expect((await sendPaddle(payload, { paddleClient: up })).status).toBe(200);
    expect(up.canceled).toEqual([]);
    expect(tombstone("sub_r7_again")).toBeNull();
    expect(unattributed("sub_r7_again").customer_id).toBe("ctm_r7_again");
    const account = env.DB.prepare("SELECT plan, member_until FROM accounts WHERE id = ?").bind(fresh.accountId).first();
    expect(account.plan).not.toBe("member");
    expect(count("entitlements WHERE account_id = ? AND plan = 'member'", fresh.accountId)).toBe(0);
    expect(count("subscriptions WHERE id = 'sub_r7_again'")).toBe(0);
  });

  it("a product subscription without custom_data and no account under its email: no cancel, waits for a person, 200 (revision 11)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const payload = paddleEventPayload("evt_r7_nobody", "subscription.created", {
      id: "sub_r7_nobody", status: "active", customer_id: "ctm_r7_nobody", customer: { email: "r7-nobody@example.com" },
    });
    const guessed = trackingPaddle();
    expect((await sendPaddle(payload, { paddleClient: guessed })).status).toBe(200);
    expect(guessed.canceled).toEqual([]);
    expect(tombstone("sub_r7_nobody")).toBeNull();
    expect(unattributed("sub_r7_nobody")).toEqual({
      customer_id: "ctm_r7_nobody", email: "r7-nobody@example.com", price_id: "pri_test_monthly", status: "active",
      first_seen_at: now, last_seen_at: now, event_id: "evt_r7_nobody",
    });
    // The log line names no person.
    const logged = warn.mock.calls.map((call) => String(call[0])).filter((line) => line.includes("paddle_unattributed"));
    expect(logged.length).toBe(1);
    expect(logged[0]).not.toContain("r7-nobody@example.com");
    expect(logged[0]).not.toContain("ctm_r7_nobody");
    const cron = trackingPaddle();
    await runScheduled(env, now + 60, { paddleClient: cron });
    expect(cron.canceled).toEqual([]);

    // Without an email (the customer lookup found none) nothing is known: 503, no cancel, no tombstone.
    const blind = paddleEventPayload("evt_r7_blind", "subscription.created", { id: "sub_r7_blind", status: "active", customer_id: "ctm_r7_blind" });
    const client = trackingPaddle();
    expect((await sendPaddle(blind, { paddleClient: client })).status).toBe(503);
    expect(client.canceled).toEqual([]);
    expect(tombstone("sub_r7_blind")).toBeNull();
  });

  it("an existing account under the email still binds an event without custom_data", async () => {
    const email = "r7-binds@example.com";
    const { accountId } = await login(email);
    const client = trackingPaddle();
    expect((await paddleSubscriptionCreated(email, "sub_r7_binds", "evt_r7_binds", { paddleClient: client })).status).toBe(200);
    expect(client.canceled).toEqual([]);
    expect(env.DB.prepare("SELECT plan FROM accounts WHERE id = ?").bind(accountId).first().plan).toBe("member");
  });

});

describe("revision 7: an upload that stops early keeps its key for the reclaim", () => {
  it("cron HEAD sees no object, the upload lands, a purge claim freezes it, its delete fails: the next cron reclaims the object", async () => {
    const { token, accountId } = await member("r7-drop@example.com");
    let release;
    let paused;
    const reachedPut = new Promise((resolve) => { paused = resolve; });
    r2.beforePut = () => { paused(); return new Promise((resolve) => { release = resolve; }); };
    const uploading = upload(token, png());
    await reachedPut;
    r2.beforePut = null;

    vi.spyOn(console, "error").mockImplementation(() => {});
    const cronAt = now + DAY + 60;
    let uploadResult;
    const head = r2.head.bind(r2);
    r2.head = async (key) => {
      const answer = await head(key);
      r2.head = head;
      // Right after the HEAD: a purge claims the account, the bytes land, the upload stops at the frozen check and its delete fails.
      env.DB.prepare("INSERT INTO cloud_accounts (account_id, quota_bytes, updated_at, purge_claimed_at) VALUES (?, NULL, ?, ?) ON CONFLICT(account_id) DO UPDATE SET purge_claimed_at = excluded.purge_claimed_at")
        .bind(accountId, cronAt, cronAt).run();
      r2.failDeleteFor = `u/${accountId}/`;
      release();
      uploadResult = await uploading;
      return answer;
    };
    const raced = await runScheduled(env, cronAt);
    r2.head = head;
    expect(uploadResult.status).toBe(409);
    expect((await uploadResult.json()).error).toBe("cloud_account_frozen");
    expect(raced.reclaimed).toBe(0);
    expect(r2.keysFor(accountId).filter((key) => key.endsWith("/original"))).toHaveLength(1);
    expect(env.DB.prepare("SELECT version FROM pending_uploads WHERE account_id = ?").bind(accountId).first()).toEqual({ version: 1 });

    r2.failDeleteFor = null;
    env.DB.prepare("UPDATE cloud_accounts SET purge_claimed_at = NULL WHERE account_id = ?").bind(accountId).run();
    expect((await runScheduled(env, cronAt + 60)).reclaimed).toBe(1);
    expect(r2.keysFor(accountId)).toHaveLength(0);
    expect(count("pending_uploads")).toBe(0);
  });
});

describe("revision 8: deleted-account cancels reach the cron; a bound customer id is never an orphan", () => {
  it("redeem, delete, same email signs up again, old account's event: no ticket left, nothing canceled, waits for a person (revision 12)", async () => {
    const email = "r8-again@example.com";
    const old = await login(email);
    await redeemedCheckout(old.token);
    // An abandoned checkout stops the deletion for 24 hours only.
    now += DAY + 1;
    expect((await call("/account", { method: "DELETE" }, old.token)).status).toBe(200);
    const fresh = await login(email);
    expect(fresh.accountId).not.toBe(old.accountId);

    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const payload = paddleEventPayload("evt_r8_again", "transaction.completed", {
      id: "txn_r8_again", subscription_id: "sub_r8_again", status: "completed", customer_id: "ctm_r8_again",
      customer: { email }, custom_data: claimFor(old.accountId),
      billing_period: { ends_at: new Date((now + 30 * DAY) * 1000).toISOString() },
    });
    const client = trackingPaddle();
    expect((await sendPaddle(payload, { paddleClient: client })).status).toBe(200);
    expect(tombstone("sub_r8_again")).toBeNull();
    expect(unattributed("sub_r8_again").customer_id).toBe("ctm_r8_again");
    await runScheduled(env, now + 60, { paddleClient: client });
    expect(client.canceled).toEqual([]);
    expect(count("entitlements WHERE account_id = ? AND plan = 'member'", fresh.accountId)).toBe(0);
    expect(count("subscriptions WHERE id = 'sub_r8_again'")).toBe(0);
  });

  it("a transaction event without a subscription id queues no tombstone under the transaction id", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const payload = paddleEventPayload("evt_r8_txn_only", "transaction.completed", {
      id: "txn_r8_only", status: "completed", customer_id: "ctm_r8_only", custom_data: { account_id: "gone-r8" },
    });
    const client = trackingPaddle();
    expect((await sendPaddle(payload, { paddleClient: client })).status).toBe(200);
    expect(client.canceled).toEqual([]);
    expect(tombstone("txn_r8_only")).toBeNull();
  });

  it("bound customer id, email changed at Paddle, yearly transaction without custom_data: recorded, no cancel, no tombstone", async () => {
    const email = "r8-bound@example.com";
    const { accountId } = await login(email);
    expect((await paddleSubscriptionCreated(email, "sub_r8_first", "evt_r8_first")).status).toBe(200);
    expect(env.DB.prepare("SELECT paddle_customer_id FROM accounts WHERE id = ?").bind(accountId).first().paddle_customer_id)
      .toBe("ctm_sub_r8_first");

    const client = trackingPaddle();
    const payload = paddleEventPayload("evt_r8_yearly", "transaction.completed", {
      id: "txn_r8_yearly", subscription_id: "sub_r8_yearly", status: "completed", customer_id: "ctm_sub_r8_first",
      customer: { email: "r8-changed@example.com" },
      items: [{ price: { id: "pri_test_yearly" } }],
      current_billing_period: { ends_at: new Date((now + 365 * DAY) * 1000).toISOString() },
    });
    expect((await sendPaddle(payload, { paddleClient: client })).status).toBe(200);
    expect(client.canceled).toEqual([]);
    expect(tombstone("sub_r8_yearly")).toBeNull();
    const row = env.DB.prepare("SELECT account_id, price_id FROM subscriptions WHERE id = 'sub_r8_yearly'").first();
    expect(row).toEqual({ account_id: accountId, price_id: "pri_test_yearly" });
    const account = env.DB.prepare("SELECT plan, member_until FROM accounts WHERE id = ?").bind(accountId).first();
    expect(account.plan).toBe("member");
    expect(account.member_until).toBe(new Date((now + 365 * DAY) * 1000).toISOString());
  });
  it("customer id bound only to B, new email belongs to unbound A, yearly without custom_data: recorded to B; A deletes without a cancel (revision 9)", async () => {
    const b = await login("r9-b@example.com");
    expect((await paddleSubscriptionCreated("r9-b@example.com", "sub_r9_b", "evt_r9_b")).status).toBe(200);
    const a = await login("r9-a@example.com");
    const client = trackingPaddle();
    const payload = paddleEventPayload("evt_r9_yearly", "transaction.completed", {
      id: "txn_r9_yearly", subscription_id: "sub_r9_yearly", status: "completed", customer_id: "ctm_sub_r9_b",
      customer: { email: "r9-a@example.com" },
      items: [{ price: { id: "pri_test_yearly" } }],
      current_billing_period: { ends_at: new Date((now + 365 * DAY) * 1000).toISOString() },
    });
    expect((await sendPaddle(payload, { paddleClient: client })).status).toBe(200);
    expect(env.DB.prepare("SELECT account_id FROM subscriptions WHERE id = 'sub_r9_yearly'").first().account_id).toBe(b.accountId);
    const accountA = env.DB.prepare("SELECT plan, paddle_customer_id FROM accounts WHERE id = ?").bind(a.accountId).first();
    expect(accountA).toEqual({ plan: "free", paddle_customer_id: null });
    expect(count("entitlements WHERE account_id = ? AND plan = 'member'", a.accountId)).toBe(0);
    const deleting = trackingPaddle();
    expect((await call("/account", { method: "DELETE" }, a.token, { paddleClient: deleting })).status).toBe(200);
    expect(deleting.canceled).toEqual([]);
    expect(client.canceled).toEqual([]);
  });

  it("email matches an account bound to another customer id: 503, no third account gets the customer id (revision 9)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await login("r9-x@example.com");
    expect((await paddleSubscriptionCreated("r9-x@example.com", "sub_r9_x", "evt_r9_x")).status).toBe(200);
    const c = await login("r9-c@example.com");
    expect((await paddleSubscriptionCreated("r9-c@example.com", "sub_r9_c", "evt_r9_c")).status).toBe(200);
    const client = trackingPaddle();
    const payload = paddleEventPayload("evt_r9_third", "transaction.completed", {
      id: "txn_r9_third", subscription_id: "sub_r9_third", status: "completed", customer_id: "ctm_r9_unbound",
      customer: { email: "r9-c@example.com" },
      current_billing_period: { ends_at: new Date((now + 30 * DAY) * 1000).toISOString() },
    });
    expect((await sendPaddle(payload, { paddleClient: client })).status).toBe(503);
    expect(count("subscriptions WHERE id = 'sub_r9_third'")).toBe(0);
    expect(count("accounts WHERE paddle_customer_id = 'ctm_r9_unbound'")).toBe(0);
    expect(env.DB.prepare("SELECT paddle_customer_id FROM accounts WHERE id = ?").bind(c.accountId).first().paddle_customer_id)
      .toBe("ctm_sub_r9_c");
    expect(client.canceled).toEqual([]);
  });

  it("customer id bound to two accounts, email hits an unbound third: 503, the third is not bound (revision 9)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await login("r9-m1@example.com");
    expect((await paddleSubscriptionCreated("r9-m1@example.com", "sub_r9_m1", "evt_r9_m1")).status).toBe(200);
    const m2 = await login("r9-m2@example.com");
    env.DB.prepare("UPDATE accounts SET paddle_customer_id = 'ctm_sub_r9_m1' WHERE id = ?").bind(m2.accountId).run();
    const third = await login("r9-third@example.com");
    const client = trackingPaddle();
    const payload = paddleEventPayload("evt_r9_multi", "transaction.completed", {
      id: "txn_r9_multi", subscription_id: "sub_r9_multi", status: "completed", customer_id: "ctm_sub_r9_m1",
      customer: { email: "r9-third@example.com" },
      current_billing_period: { ends_at: new Date((now + 30 * DAY) * 1000).toISOString() },
    });
    expect((await sendPaddle(payload, { paddleClient: client })).status).toBe(503);
    expect(count("subscriptions WHERE id = 'sub_r9_multi'")).toBe(0);
    expect(env.DB.prepare("SELECT plan, paddle_customer_id FROM accounts WHERE id = ?").bind(third.accountId).first())
      .toEqual({ plan: "free", paddle_customer_id: null });
    expect(client.canceled).toEqual([]);
  });

  it("a transaction event without a subscription id writes no confirmed tombstone when the cancel succeeds (revision 9)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const payload = paddleEventPayload("evt_r9_txn_only", "transaction.completed", {
      id: "txn_r9_only", status: "completed", customer_id: "ctm_r9_only", custom_data: { account_id: "gone-r9" },
    });
    expect((await sendPaddle(payload, { paddleClient: trackingPaddle() })).status).toBe(200);
    expect(tombstone("txn_r9_only")).toBeNull();
  });
});

describe("revision 10: a renewal keeps the subscription's customer id", () => {
  it("historical double binding, A renews with the shared customer id: A keeps it, A's yearly without custom_data is 503, B cannot delete while B's bills", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const a = await login("r10-a@example.com");
    expect((await paddleSubscriptionCreated("r10-a@example.com", "sub_r10_a", "evt_r10_a")).status).toBe(200);
    const b = await login("r10-b@example.com");
    await redeemedCheckout(b.token);
    expect((await paddleSubscriptionCreated("r10-b@example.com", "sub_r10_b", "evt_r10_b", {}, claimFor(b.accountId))).status).toBe(200);
    // Historical double binding: the shared id sits on A's subscription row and on B's account.
    env.DB.prepare("UPDATE accounts SET paddle_customer_id = NULL WHERE id = ?").bind(a.accountId).run();
    env.DB.prepare("UPDATE accounts SET paddle_customer_id = 'ctm_sub_r10_a' WHERE id = ?").bind(b.accountId).run();

    const renew = paddleEventPayload("evt_r10_renew", "subscription.updated", {
      id: "sub_r10_a", status: "active", customer_id: "ctm_sub_r10_a", customer: { email: "r10-a@example.com" },
    });
    expect((await sendPaddle(renew, { paddleClient: trackingPaddle() })).status).toBe(200);
    const rowA = env.DB.prepare("SELECT account_id, paddle_customer_id, event_id FROM subscriptions WHERE id = 'sub_r10_a'").first();
    expect(rowA).toEqual({ account_id: a.accountId, paddle_customer_id: "ctm_sub_r10_a", event_id: "evt_r10_renew" });

    const client = trackingPaddle();
    const yearly = paddleEventPayload("evt_r10_yearly", "transaction.completed", {
      id: "txn_r10_yearly", subscription_id: "sub_r10_yearly", status: "completed", customer_id: "ctm_sub_r10_a",
      customer: { email: "r10-a@example.com" },
      items: [{ price: { id: "pri_test_yearly" } }],
      current_billing_period: { ends_at: new Date((now + 365 * DAY) * 1000).toISOString() },
    });
    expect((await sendPaddle(yearly, { paddleClient: client })).status).toBe(503);
    expect(count("subscriptions WHERE id = 'sub_r10_yearly'")).toBe(0);
    expect(client.canceled).toEqual([]);

    const deleting = trackingPaddle();
    expect((await call("/account", { method: "DELETE" }, b.token, { paddleClient: deleting })).status).toBe(409);
    expect(deleting.canceled).toEqual([]);
    expect(count("subscriptions WHERE id IN ('sub_r10_a', 'sub_r10_b')")).toBe(2);
  });
});

describe("revision 11: only the subscription id proves an orphan; guesses wait for a person", () => {
  const yearlyEnds = () => new Date((now + 365 * DAY) * 1000).toISOString();

  it("Paddle moves the subscription to a new free customer id; that customer's yearly is recorded to the account, no cancel", async () => {
    const a = await login("r11-a@example.com");
    expect((await paddleSubscriptionCreated("r11-a@example.com", "sub_r11_a", "evt_r11_a")).status).toBe(200);
    const client = trackingPaddle();
    const moved = paddleEventPayload("evt_r11_moved", "subscription.updated", {
      id: "sub_r11_a", status: "active", customer_id: "ctm_r11_new", customer: { email: "r11-a@example.com" },
    });
    expect((await sendPaddle(moved, { paddleClient: client })).status).toBe(200);
    expect(env.DB.prepare("SELECT paddle_customer_id FROM subscriptions WHERE id = 'sub_r11_a'").first().paddle_customer_id)
      .toBe("ctm_r11_new");

    const yearly = paddleEventPayload("evt_r11_yearly", "transaction.completed", {
      id: "txn_r11_yearly", subscription_id: "sub_r11_yearly", status: "completed", customer_id: "ctm_r11_new",
      customer: { email: "r11-unknown@example.com" },
      items: [{ price: { id: "pri_test_yearly" } }],
      current_billing_period: { ends_at: yearlyEnds() },
    });
    expect((await sendPaddle(yearly, { paddleClient: client })).status).toBe(200);
    expect(client.canceled).toEqual([]);
    expect(tombstone("sub_r11_yearly")).toBeNull();
    expect(unattributed("sub_r11_yearly")).toBeNull();
    expect(env.DB.prepare("SELECT account_id FROM subscriptions WHERE id = 'sub_r11_yearly'").first().account_id).toBe(a.accountId);
    expect(env.DB.prepare("SELECT plan, member_until FROM accounts WHERE id = ?").bind(a.accountId).first())
      .toEqual({ plan: "member", member_until: yearlyEnds() });
  });

  it("a new customer id owned by another account, or none at all, keeps the subscription's old one", async () => {
    await login("r11-keep@example.com");
    expect((await paddleSubscriptionCreated("r11-keep@example.com", "sub_r11_keep", "evt_r11_keep")).status).toBe(200);
    await login("r11-other@example.com");
    expect((await paddleSubscriptionCreated("r11-other@example.com", "sub_r11_other", "evt_r11_other")).status).toBe(200);
    const contested = paddleEventPayload("evt_r11_contested", "subscription.updated", {
      id: "sub_r11_keep", status: "active", customer_id: "ctm_sub_r11_other", customer: { email: "r11-keep@example.com" },
    });
    expect((await sendPaddle(contested, { paddleClient: trackingPaddle() })).status).toBe(200);
    expect(env.DB.prepare("SELECT paddle_customer_id FROM subscriptions WHERE id = 'sub_r11_keep'").first().paddle_customer_id)
      .toBe("ctm_sub_r11_keep");
    now += 1;
    const missing = paddleEventPayload("evt_r11_missing", "subscription.updated", {
      id: "sub_r11_keep", status: "active", customer: { email: "r11-keep@example.com" },
    });
    expect((await sendPaddle(missing, { paddleClient: trackingPaddle() })).status).toBe(200);
    const row = env.DB.prepare("SELECT paddle_customer_id, event_id FROM subscriptions WHERE id = 'sub_r11_keep'").first();
    expect(row).toEqual({ paddle_customer_id: "ctm_sub_r11_keep", event_id: "evt_r11_missing" });
  });

  it("deletion marked over a billing subscription: its events and another payer's yearly under its customer id write nothing, the deletion answers 409 (revision 15)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const d = await login("r11-d@example.com");
    await redeemedCheckout(d.token);
    expect((await paddleSubscriptionCreated("r11-d@example.com", "sub_r11_d", "evt_r11_d", {}, claimFor(d.accountId))).status).toBe(200);
    markDeleting(d.accountId);
    const client = trackingPaddle();
    const moved = paddleEventPayload("evt_r11_d_moved", "subscription.updated", {
      id: "sub_r11_d", status: "active", customer_id: "ctm_r11_d_new", customer: { email: "r11-d@example.com" },
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await sendPaddle(moved, { paddleClient: client })).status).toBe(200);
    expect(client.canceled).toEqual([]);
    // A deleting account gets no writes: the row keeps its customer id.
    expect(env.DB.prepare("SELECT paddle_customer_id FROM subscriptions WHERE id = 'sub_r11_d'").first().paddle_customer_id)
      .toBe("ctm_sub_r11_d");

    const e = await login("r11-e@example.com");
    const yearly = paddleEventPayload("evt_r11_e_yearly", "transaction.completed", {
      id: "txn_r11_e", subscription_id: "sub_r11_e", status: "completed", customer_id: "ctm_sub_r11_d",
      customer: { email: "r11-e@example.com" },
      items: [{ price: { id: "pri_test_yearly" } }],
      current_billing_period: { ends_at: yearlyEnds() },
    });
    expect((await sendPaddle(yearly, { paddleClient: client })).status).toBe(200);
    expect(client.canceled).toEqual([]);
    expect(tombstone("sub_r11_e")).toBeNull();
    expect(count("subscriptions WHERE id = 'sub_r11_e'")).toBe(0);
    expect(unattributed("sub_r11_e").customer_id).toBe("ctm_sub_r11_d");

    const deleting = trackingPaddle();
    expect((await call("/account", { method: "DELETE" }, d.token, { paddleClient: deleting })).status).toBe(409);
    expect(deleting.canceled).toEqual([]);
    expect(count("accounts WHERE id = ?", d.accountId)).toBe(1);
    expect(count("accounts WHERE id = ?", e.accountId)).toBe(1);
  });

  it("an email-only match to a deleting account: no cancel, waits for a person, 200", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { accountId } = await login("r11-guess@example.com");
    markDeleting(accountId);
    const client = trackingPaddle();
    expect((await paddleSubscriptionCreated("r11-guess@example.com", "sub_r11_guess", "evt_r11_guess", { paddleClient: client })).status)
      .toBe(200);
    expect(client.canceled).toEqual([]);
    expect(tombstone("sub_r11_guess")).toBeNull();
    expect(count("subscriptions WHERE id = 'sub_r11_guess'")).toBe(0);
    expect(unattributed("sub_r11_guess").email).toBe("r11-guess@example.com");
  });

  it("a waiting subscription leaves the table once a later event ties it to an account", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const first = paddleEventPayload("evt_r11_wait", "subscription.created", {
      id: "sub_r11_wait", status: "active", customer_id: "ctm_r11_wait", customer: { email: "r11-wait@example.com" },
    });
    expect((await sendPaddle(first, { paddleClient: trackingPaddle() })).status).toBe(200);
    expect(unattributed("sub_r11_wait").first_seen_at).toBe(now);
    const firstSeen = now;
    now += 60;
    expect((await sendPaddle(paddleEventPayload("evt_r11_wait2", "subscription.updated", {
      id: "sub_r11_wait", status: "active", customer_id: "ctm_r11_wait", customer: { email: "r11-wait@example.com" },
    }), { paddleClient: trackingPaddle() })).status).toBe(200);
    expect(unattributed("sub_r11_wait")).toMatchObject({ first_seen_at: firstSeen, last_seen_at: now, event_id: "evt_r11_wait2" });

    const { accountId } = await login("r11-wait@example.com");
    now += 60;
    const client = trackingPaddle();
    expect((await sendPaddle(paddleEventPayload("evt_r11_wait3", "subscription.updated", {
      id: "sub_r11_wait", status: "active", customer_id: "ctm_r11_wait", customer: { email: "r11-wait@example.com" },
    }), { paddleClient: client })).status).toBe(200);
    expect(client.canceled).toEqual([]);
    expect(unattributed("sub_r11_wait")).toBeNull();
    expect(env.DB.prepare("SELECT plan FROM accounts WHERE id = ?").bind(accountId).first().plan).toBe("member");
  });
});

describe("revision 12: attribution (revision 15: deletion cancels nothing)", () => {
  const yearlyEnds = () => new Date((now + 365 * DAY) * 1000).toISOString();
  const attribution = (id) => env.DB.prepare("SELECT attribution FROM subscriptions WHERE id = ?").bind(id).first()?.attribution;

  function yearlyFor(eventId, subscriptionId, customerId, email) {
    return paddleEventPayload(eventId, "transaction.completed", {
      id: `txn_${subscriptionId}`, subscription_id: subscriptionId, status: "completed", customer_id: customerId,
      customer: { email }, items: [{ price: { id: "pri_test_yearly" } }], current_billing_period: { ends_at: yearlyEnds() },
    });
  }

  it("the webhook reads the old state, the deletion mark lands before its write: no row, no cancel, waits for a person (codex review 9, case 1)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const a = await login("r12-race@example.com");
    await redeemedCheckout(a.token);
    expect((await paddleSubscriptionCreated("r12-race@example.com", "sub_r12_a", "evt_r12_a", {}, claimFor(a.accountId))).status).toBe(200);
    expect(attribution("sub_r12_a")).toBe("hard");

    // Another payer's yearly under A's old customer id, other email, no ticket.
    let marked = false;
    const hooked = hookedEnv(
      (sql) => sql.includes("FROM cloud_accounts WHERE account_id = ? AND deleting_at IS NOT NULL"),
      async () => { if (!marked) { marked = true; markDeleting(a.accountId); } },
    );
    const client = trackingPaddle();
    const response = await sendPaddle(yearlyFor("evt_r12_race", "sub_r12_race", "ctm_sub_r12_a", "r12-payer@example.com"),
                                      { paddleClient: client }, hooked);
    expect(marked).toBe(true);
    // The mark landed after the read: the batch's guard fails, nothing is written, Paddle resends (revision 14).
    expect(response.status).toBe(503);
    expect(count("subscriptions WHERE id = 'sub_r12_race'")).toBe(0);
    expect(unattributed("sub_r12_race")).toBeNull();
    expect(count("webhook_events WHERE event_id = 'evt_r12_race'")).toBe(0);
    expect((await sendPaddle(yearlyFor("evt_r12_race", "sub_r12_race", "ctm_sub_r12_a", "r12-payer@example.com"),
                             { paddleClient: client })).status).toBe(200);
    expect(count("subscriptions WHERE id = 'sub_r12_race'")).toBe(0);
    expect(unattributed("sub_r12_race").customer_id).toBe("ctm_sub_r12_a");

    // A's own subscription still bills: the deletion is refused until A cancels it.
    const deleting = trackingPaddle();
    expect((await call("/account", { method: "DELETE" }, a.token, { paddleClient: deleting })).status).toBe(409);
    env.DB.prepare("UPDATE subscriptions SET status = 'canceled' WHERE id = 'sub_r12_a'").run();
    paddleSays("sub_r12_a", "canceled", null, paddleCustomerOf("sub_r12_a"));
    // Paddle still bills the other payer's yearly under A's customer id (revision 16: Paddle's answer decides).
    expect((await call("/account", { method: "DELETE" }, a.token, { paddleClient: deleting })).status).toBe(409);
    paddleSays("sub_r12_race", "canceled", null, "ctm_sub_r12_a");
    expect((await call("/account", { method: "DELETE" }, a.token, { paddleClient: deleting })).status).toBe(200);
    expect(deleting.canceled).toEqual([]);
    expect(client.canceled).toEqual([]);
    expect(tombstone("sub_r12_race")).toBeNull();
    expect(unattributed("sub_r12_race")).not.toBeNull();
  });

  it("an inferred row blocks the deletion like a hard one; canceled or scheduled to cancel, both let it through (revision 15)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const a = await login("r12-inferred@example.com");
    await redeemedCheckout(a.token);
    expect((await paddleSubscriptionCreated("r12-inferred@example.com", "sub_r12_b", "evt_r12_b", {}, claimFor(a.accountId))).status).toBe(200);
    expect((await sendPaddle(yearlyFor("evt_r12_guess", "sub_r12_guess", "ctm_sub_r12_b", "r12-payer2@example.com"),
                             { paddleClient: trackingPaddle() })).status).toBe(200);
    expect(attribution("sub_r12_guess")).toBe("inferred");

    const deleting = trackingPaddle();
    expect((await call("/account", { method: "DELETE" }, a.token, { paddleClient: deleting })).status).toBe(409);
    now += 1;
    const canceled = paddleEventPayload("evt_r12_b_cancel", "subscription.canceled", { id: "sub_r12_b", status: "canceled", customer_id: "ctm_sub_r12_b" });
    expect((await sendPaddle(canceled)).status).toBe(200);
    expect((await call("/account", { method: "DELETE" }, a.token, { paddleClient: deleting })).status).toBe(409);
    env.DB.prepare("UPDATE subscriptions SET cancel_scheduled = 1 WHERE id = 'sub_r12_guess'").run();
    paddleSays("sub_r12_guess", "active", "cancel", paddleCustomerOf("sub_r12_guess"));
    expect((await call("/account", { method: "DELETE" }, a.token, { paddleClient: deleting })).status).toBe(200);
    expect(deleting.canceled).toEqual([]);
    expect(count("accounts WHERE id = ?", a.accountId)).toBe(0);
    expect(tombstone("sub_r12_guess")).toBeNull();
    expect(count("paddle_unattributed WHERE subscription_id IN ('sub_r12_b', 'sub_r12_guess')")).toBe(0);
  });

  it("a deleting account named only by custom_data.account_id, no redeemed ticket: no cancel, waits for a person (codex review 9, case 2)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const email = "r12-claim@example.com";
    const { accountId } = await login(email);
    markDeleting(accountId);
    const client = trackingPaddle();
    expect((await paddleSubscriptionCreated(email, "sub_r12_claim", "evt_r12_claim", { paddleClient: client }, claimFor(accountId))).status).toBe(200);
    expect(client.canceled).toEqual([]);
    expect(tombstone("sub_r12_claim")).toBeNull();
    expect(count("subscriptions WHERE id = 'sub_r12_claim'")).toBe(0);
    expect(unattributed("sub_r12_claim").customer_id).toBe("ctm_sub_r12_claim");
  });

  it("custom_data naming an account that does not exist: no cancel, no tombstone, waits for a person", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const client = trackingPaddle();
    const payload = paddleEventPayload("evt_r12_ghost", "subscription.created", {
      id: "sub_r12_ghost", status: "active", customer_id: "ctm_r12_ghost", custom_data: { account_id: "never-existed" },
    });
    expect((await sendPaddle(payload, { paddleClient: client })).status).toBe(200);
    expect(client.canceled).toEqual([]);
    expect(tombstone("sub_r12_ghost")).toBeNull();
    expect(unattributed("sub_r12_ghost").customer_id).toBe("ctm_r12_ghost");
  });

  it("a ticket-verified event marks the subscription hard; an email match alone stays inferred", async () => {
    const a = await login("r12-hard@example.com");
    expect((await paddleSubscriptionCreated("r12-hard@example.com", "sub_r12_email", "evt_r12_email")).status).toBe(200);
    expect(attribution("sub_r12_email")).toBe("inferred");
    await redeemedCheckout(a.token);
    now += 1;
    expect((await paddleSubscriptionCreated("r12-hard@example.com", "sub_r12_email", "evt_r12_email2", {}, claimFor(a.accountId))).status).toBe(200);
    expect(attribution("sub_r12_email")).toBe("hard");
  });
});

describe("revision 13: subscription ownership does not depend on event order", () => {
  const row = (id) => env.DB.prepare("SELECT account_id, attribution FROM subscriptions WHERE id = ?").bind(id).first();
  const reasonOf = (id) => env.DB.prepare("SELECT reason FROM paddle_unattributed WHERE subscription_id = ?").bind(id).first()?.reason;

  /** ticket: false sends custom_data with account_id alone (no ticket_id), which proves nothing (revision 16). */
  function payment({ id, subscription, customer, email, claim, update = false, yearly = false, offset = 0, ticket = true }) {
    return JSON.stringify({
      event_id: id,
      event_type: update ? "subscription.updated" : "subscription.created",
      occurred_at: new Date((now + offset) * 1000).toISOString(),
      data: {
        id: subscription, status: "active", customer_id: customer, customer: { email },
        items: [{ price: { id: yearly ? "pri_test_yearly" : "pri_test_monthly" } }],
        current_billing_period: { ends_at: new Date((now + (yearly ? 365 : 30) * DAY) * 1000).toISOString() },
        ...(claim ? { custom_data: ticket ? claimFor(claim) : { account_id: claim } } : {}),
      },
    });
  }

  /** Holds the first subscription write for `subscriptionId` with `attribution`, before or after it runs. */
  function suspendedEnv(subscriptionId, attribution, side) {
    let reached;
    let release;
    let fired = false;
    const suspended = new Promise((resolve) => { reached = resolve; });
    const continued = new Promise((resolve) => { release = resolve; });
    const inner = env.DB;
    const matches = (sql, values) => !fired && sql.includes("INSERT INTO subscriptions")
      && values[0] === subscriptionId && values[9] === attribution;
    const wrap = (statement, sql, values = []) => ({
      inner: statement,
      sql,
      values,
      bind: (...bound) => wrap(statement.bind(...bound), sql, bound),
      async run() {
        if (!matches(sql, values)) return statement.run();
        fired = true;
        const out = side === "after" ? statement.run() : null;
        reached();
        await continued;
        return out ?? statement.run();
      },
      first: (...args) => statement.first(...args),
      all: () => statement.all(),
    });
    // The subscription write runs inside the webhook's batch (revision 14): the whole batch is held.
    const batch = async (statements) => {
      if (!statements.some((s) => matches(s.sql, s.values))) return inner.batch(statements.map((s) => s.inner));
      fired = true;
      const out = side === "after" ? inner.batch(statements.map((s) => s.inner)) : null;
      reached();
      await continued;
      return out ?? inner.batch(statements.map((s) => s.inner));
    };
    return {
      suspended,
      release,
      env: { ...env, DB: { prepare: (sql) => wrap(inner.prepare(sql), sql), batch, exec: (sql) => inner.exec(sql) } },
    };
  }

  async function paused(hold, response) {
    await Promise.race([
      hold.suspended,
      response.then(async (result) => { throw new Error(`callback ended without pause ${result.status} ${await result.text()}`); }),
    ]);
  }

  it("a later inferred event read before the hard write does not move the hard owner (codex review 10, case 1)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const a = { ...(await login("r13-a@example.com")), email: "r13-a@example.com" };
    const b = { ...(await login("r13-b@example.com")), email: "r13-b@example.com" };
    await redeemedCheckout(b.token);
    expect((await sendPaddle(payment({ id: "evt_r13_prior", subscription: "sub_r13_b", customer: "ctm_r13_shared", email: b.email, claim: b.accountId, offset: 1 }))).status).toBe(200);
    await redeemedCheckout(a.token);
    const hold = suspendedEnv("sub_r13_a", "inferred", "before");
    const later = sendPaddle(payment({ id: "evt_r13_updated", subscription: "sub_r13_a", customer: "ctm_r13_shared", email: b.email,
                                       claim: a.accountId, offset: 3, update: true, yearly: true, ticket: false }), {}, hold.env);
    await paused(hold, later);
    expect((await sendPaddle(payment({ id: "evt_r13_created", subscription: "sub_r13_a", customer: "ctm_r13_shared", email: b.email,
                                       claim: a.accountId, offset: 2 }))).status).toBe(200);
    expect(row("sub_r13_a")).toEqual({ account_id: a.accountId, attribution: "hard" });
    hold.release();
    // The owner changed under it: retried, and the retry resolves A from the row.
    expect((await later).status).toBe(503);
    expect(row("sub_r13_a")).toEqual({ account_id: a.accountId, attribution: "hard" });
    expect((await sendPaddle(payment({ id: "evt_r13_updated", subscription: "sub_r13_a", customer: "ctm_r13_shared", email: b.email,
                                       claim: a.accountId, offset: 3, update: true, yearly: true, ticket: false }))).status).toBe(200);
    expect(row("sub_r13_a")).toEqual({ account_id: a.accountId, attribution: "hard" });
    const client = trackingPaddle();
    expect((await call("/account", { method: "DELETE" }, b.token, { paddleClient: client })).status).toBe(409);
    expect(client.canceled).toEqual([]);
    expect(row("sub_r13_a")).toEqual({ account_id: a.accountId, attribution: "hard" });
  });

  it("an older ticket-verified event that loses the race to a newer inferred one still makes the row hard (codex review 10, case 2)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const user = { ...(await login("r13-missed@example.com")), email: "r13-missed@example.com" };
    await redeemedCheckout(user.token);
    const hold = suspendedEnv("sub_r13_missed", "hard", "before");
    const older = sendPaddle(payment({ id: "evt_r13_m1", subscription: "sub_r13_missed", customer: "ctm_r13_m", email: user.email,
                                       claim: user.accountId, offset: 1 }), {}, hold.env);
    await paused(hold, older);
    expect((await sendPaddle(payment({ id: "evt_r13_m2", subscription: "sub_r13_missed", customer: "ctm_r13_m", email: user.email,
                                       claim: user.accountId, offset: 2, update: true, yearly: true, ticket: false }))).status).toBe(200);
    expect(row("sub_r13_missed").attribution).toBe("inferred");
    hold.release();
    // The row changed after the read: nothing written, 503; Paddle's resend upgrades it (revision 14).
    expect((await older).status).toBe(503);
    expect(row("sub_r13_missed").attribution).toBe("inferred");
    expect((await sendPaddle(payment({ id: "evt_r13_m1", subscription: "sub_r13_missed", customer: "ctm_r13_m", email: user.email,
                                       claim: user.accountId, offset: 1 }))).status).toBe(200);
    expect(row("sub_r13_missed")).toEqual({ account_id: user.accountId, attribution: "hard" });
    // The newer event's state stays.
    expect(env.DB.prepare("SELECT price_id, event_id FROM subscriptions WHERE id = 'sub_r13_missed'").first())
      .toEqual({ price_id: "pri_test_yearly", event_id: "evt_r13_m2" });
    const client = trackingPaddle();
    expect((await call("/account", { method: "DELETE" }, user.token, { paddleClient: client })).status).toBe(409);
    expect(client.canceled).toEqual([]);
    expect(unattributed("sub_r13_missed")).toBeNull();
  });

  it("an older hard event arriving after a newer inferred one upgrades the row (no race)", async () => {
    const user = { ...(await login("r13-late@example.com")), email: "r13-late@example.com" };
    await redeemedCheckout(user.token);
    expect((await sendPaddle(payment({ id: "evt_r13_l2", subscription: "sub_r13_late", customer: "ctm_r13_late", email: user.email,
                                       offset: 5, update: true }))).status).toBe(200);
    expect(row("sub_r13_late").attribution).toBe("inferred");
    expect((await sendPaddle(payment({ id: "evt_r13_l1", subscription: "sub_r13_late", customer: "ctm_r13_late", email: user.email,
                                       claim: user.accountId, offset: 1 }))).status).toBe(200);
    expect(row("sub_r13_late")).toEqual({ account_id: user.accountId, attribution: "hard" });
    expect(env.DB.prepare("SELECT event_id FROM subscriptions WHERE id = 'sub_r13_late'").first().event_id).toBe("evt_r13_l2");
  });

  it("two hard proofs for different accounts: the recorded owner stays, the event waits for a person with an error log", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const a = { ...(await login("r13-ha@example.com")), email: "r13-ha@example.com" };
    const b = { ...(await login("r13-hb@example.com")), email: "r13-hb@example.com" };
    await redeemedCheckout(a.token);
    await redeemedCheckout(b.token);
    expect((await sendPaddle(payment({ id: "evt_r13_h1", subscription: "sub_r13_hard", customer: "ctm_r13_hard", email: a.email, claim: a.accountId }))).status).toBe(200);
    expect(row("sub_r13_hard")).toEqual({ account_id: a.accountId, attribution: "hard" });
    expect((await sendPaddle(payment({ id: "evt_r13_h2", subscription: "sub_r13_hard", customer: "ctm_r13_hard", email: b.email,
                                       claim: b.accountId, offset: 1, update: true }))).status).toBe(200);
    expect(row("sub_r13_hard")).toEqual({ account_id: a.accountId, attribution: "hard" });
    expect(reasonOf("sub_r13_hard")).toBe("hard_conflict");
    expect(error.mock.calls.some((c) => String(c[0]).includes("paddle_hard_conflict"))).toBe(true);
    expect(env.DB.prepare("SELECT plan FROM accounts WHERE id = ?").bind(b.accountId).first().plan).toBe("free");
  });

  it("two hard proofs racing: the second hard write keeps the first owner and records hard_conflict", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const a = { ...(await login("r13-ra@example.com")), email: "r13-ra@example.com" };
    const b = { ...(await login("r13-rb@example.com")), email: "r13-rb@example.com" };
    await redeemedCheckout(a.token);
    await redeemedCheckout(b.token);
    const hold = suspendedEnv("sub_r13_race", "hard", "before");
    const second = sendPaddle(payment({ id: "evt_r13_r2", subscription: "sub_r13_race", customer: "ctm_r13_race", email: b.email,
                                        claim: b.accountId, offset: 2 }), {}, hold.env);
    await paused(hold, second);
    expect((await sendPaddle(payment({ id: "evt_r13_r1", subscription: "sub_r13_race", customer: "ctm_r13_race", email: a.email,
                                       claim: a.accountId, offset: 1 }))).status).toBe(200);
    hold.release();
    // Nothing written, 503 (revision 14); the resend sees A's hard row and records the conflict.
    expect((await second).status).toBe(503);
    expect(reasonOf("sub_r13_race")).toBeUndefined();
    expect((await sendPaddle(payment({ id: "evt_r13_r2", subscription: "sub_r13_race", customer: "ctm_r13_race", email: b.email,
                                       claim: b.accountId, offset: 2 }))).status).toBe(200);
    expect(row("sub_r13_race")).toEqual({ account_id: a.accountId, attribution: "hard" });
    expect(reasonOf("sub_r13_race")).toBe("hard_conflict");
    expect(env.DB.prepare("SELECT plan FROM accounts WHERE id = ?").bind(b.accountId).first().plan).toBe("free");
  });

  it("a subscription written while the deletion is asked: the deletion answers 409 and the row stays (codex review 10, case 3; revision 15)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const user = { ...(await login("r13-queue@example.com")), email: "r13-queue@example.com" };
    const hold = suspendedEnv("sub_r13_queue", "inferred", "after");
    const pending = sendPaddle(payment({ id: "evt_r13_queue", subscription: "sub_r13_queue", customer: "ctm_r13_queue", email: user.email, offset: 1 }),
                               {}, hold.env);
    await paused(hold, pending);
    expect((await call("/account", { method: "DELETE" }, user.token, { paddleClient: trackingPaddle() })).status).toBe(409);
    hold.release();
    expect((await pending).status).toBe(200);
    expect(row("sub_r13_queue")).toEqual({ account_id: user.accountId, attribution: "inferred" });
    expect(unattributed("sub_r13_queue")).toBeNull();
    expect(count("accounts WHERE id = ?", user.accountId)).toBe(1);
  });

  it("the account is deleted before the subscription write: nothing written, 503, the resend waits for a person (codex review 10, case 4)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const user = { ...(await login("r13-fk@example.com")), email: "r13-fk@example.com" };
    for (const attribution of ["inferred", "hard"]) {
      if (attribution === "hard") {
        const other = { ...(await login("r13-fk2@example.com")), email: "r13-fk2@example.com" };
        await redeemedCheckout(other.token);
        Object.assign(user, other);
      }
      const id = `sub_r13_fk_${attribution}`;
      const hold = suspendedEnv(id, attribution, "before");
      const pending = sendPaddle(payment({ id: `evt_${id}`, subscription: id, customer: `ctm_${id}`, email: user.email,
                                           claim: attribution === "hard" ? user.accountId : undefined }), {}, hold.env);
      await paused(hold, pending);
      if (attribution === "hard") {
        // A redeemed checkout with no subscription bound yet stops the deletion (revision 16) ...
        const pendingDelete = await call("/account", { method: "DELETE" }, user.token, { paddleClient: trackingPaddle() });
        expect(pendingDelete.status).toBe(409);
        expect((await pendingDelete.json()).error).toBe("checkout_pending");
        // ... for 24 hours; after that the checkout counts as abandoned.
        env.DB.prepare("UPDATE checkout_tickets SET created_at = created_at - ? WHERE account_id = ?").bind(DAY + 1, user.accountId).run();
      }
      expect((await call("/account", { method: "DELETE" }, user.token, { paddleClient: trackingPaddle() })).status).toBe(200);
      hold.release();
      expect((await pending).status).toBe(503);
      expect(row(id)).toBeNull();
      expect(reasonOf(id)).toBeUndefined();
      expect(count("webhook_events WHERE event_id = ?", `evt_${id}`)).toBe(0);
      expect((await sendPaddle(payment({ id: `evt_${id}`, subscription: id, customer: `ctm_${id}`, email: user.email,
                                         claim: attribution === "hard" ? user.accountId : undefined }))).status).toBe(200);
      expect(row(id)).toBeNull();
      expect(reasonOf(id)).toBe(attribution === "hard" ? "claimed_account_missing" : "no_account");
    }
  });

  it("migration 0006: every old Paddle row stays inferred, a redeemed ticket of the same account and price included (codex review 11, case 3)", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(migrations.slice(0, -1).join("\n"));
    const insertAccount = db.prepare("INSERT INTO accounts (id, email, paddle_customer_id, created_at, updated_at) VALUES (?, ?, ?, 1, 1)");
    insertAccount.run("acc_proof", "proof@example.com", "ctm_proof");
    insertAccount.run("acc_none", "none@example.com", null);
    insertAccount.run("acc_other", "other@example.com", "ctm_mine");
    db.prepare(`INSERT INTO checkout_tickets (ticket_hash, account_id, price_id, plan, custom_data, expires_at, created_at, used_at, redeemed_source)
                VALUES (?, ?, 'pri_year', 'yearly', '{}', 9, 1, 2, 'web')`).run("t1", "acc_proof");
    db.prepare(`INSERT INTO checkout_tickets (ticket_hash, account_id, price_id, plan, custom_data, expires_at, created_at, used_at, redeemed_source)
                VALUES (?, ?, 'pri_year', 'yearly', '{}', 9, 1, 2, 'web')`).run("t2", "acc_other");
    const insertSub = db.prepare(`INSERT INTO subscriptions (id, account_id, source, paddle_customer_id, price_id, status, occurred_at, updated_at)
                                  VALUES (?, ?, 'paddle', ?, 'pri_year', 'active', 1, 1)`);
    insertSub.run("sub_proof", "acc_proof", "ctm_proof");
    insertSub.run("sub_legacy", "acc_none", "ctm_before");
    insertSub.run("sub_contradicted", "acc_other", "ctm_someone_else");
    db.exec(migrations.at(-1));
    const attr = (id) => db.prepare("SELECT attribution FROM subscriptions WHERE id = ?").get(id).attribution;
    expect(attr("sub_proof")).toBe("inferred");
    expect(attr("sub_legacy")).toBe("inferred");
    expect(attr("sub_contradicted")).toBe("inferred");
    // Revision 16: every customer id already on an account or its rows is listed under that account.
    expect(db.prepare("SELECT account_id, customer_id FROM account_paddle_customers ORDER BY account_id, customer_id").all()
      .map((entry) => ({ ...entry }))).toEqual([
      { account_id: "acc_none", customer_id: "ctm_before" },
      { account_id: "acc_other", customer_id: "ctm_mine" },
      { account_id: "acc_other", customer_id: "ctm_someone_else" },
      { account_id: "acc_proof", customer_id: "ctm_proof" },
    ]);
  });

  describe("revision 14: decide first, write once", () => {
    const customerOf = (id) => env.DB.prepare("SELECT paddle_customer_id FROM subscriptions WHERE id = ?").bind(id).first()?.paddle_customer_id;
    function portalClient() {
      const portals = [];
      return { portals, client: { ...trackingPaddle(), async createPortal(id) { portals.push(id); return "https://example.invalid/portal"; } } };
    }

    it("a 503 writes nothing: an inferred event losing the race to a hard write leaves no foreign customer id on the hard row (codex review 11, case 1)", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const a = { ...(await login("r14-ca@example.com")), email: "r14-ca@example.com" };
      const b = { ...(await login("r14-cb@example.com")), email: "r14-cb@example.com" };
      await redeemedCheckout(b.token);
      // B's own subscription binds ctm_r14_b to B.
      expect((await sendPaddle(payment({ id: "evt_r14_b", subscription: "sub_r14_b", customer: "ctm_r14_b", email: b.email, claim: b.accountId }))).status).toBe(200);
      await redeemedCheckout(a.token);
      // An event for A's subscription carrying B's customer id: inferred to B, held before its write.
      const late = () => payment({ id: "evt_r14_late", subscription: "sub_r14_a", customer: "ctm_r14_b", email: b.email,
                                   offset: 3, update: true, yearly: true });
      const hold = suspendedEnv("sub_r14_a", "inferred", "before");
      const pending = sendPaddle(late(), {}, hold.env);
      await paused(hold, pending);
      expect((await sendPaddle(payment({ id: "evt_r14_a", subscription: "sub_r14_a", customer: "ctm_r14_a", email: a.email,
                                         claim: a.accountId, offset: 2 }))).status).toBe(200);
      hold.release();
      expect((await pending).status).toBe(503);
      expect(row("sub_r14_a")).toEqual({ account_id: a.accountId, attribution: "hard" });
      expect(customerOf("sub_r14_a")).toBe("ctm_r14_a");
      expect(count("webhook_events WHERE event_id = 'evt_r14_late'")).toBe(0);
      expect(count("webhook_logs WHERE event_id = 'evt_r14_late'")).toBe(0);
      expect(env.DB.prepare("SELECT plan FROM accounts WHERE id = ?").bind(b.accountId).first().plan).toBe("member");

      // Paddle's resend: the row stays A's hard row and takes the event's customer id
      // (revision 16: never hidden). ctm_r14_b is now seen on A and on B, so neither portal opens.
      expect((await sendPaddle(late())).status).toBe(200);
      expect(row("sub_r14_a")).toEqual({ account_id: a.accountId, attribution: "hard" });
      expect(customerOf("sub_r14_a")).toBe("ctm_r14_b");
      expect(env.DB.prepare("SELECT account_id FROM account_paddle_customers WHERE customer_id = 'ctm_r14_b' ORDER BY account_id").all().results
        .map((entry) => entry.account_id)).toEqual([a.accountId, b.accountId].sort());
      const { portals, client } = portalClient();
      expect((await call("/billing/portal", {}, a.token, { paddleClient: client })).status).toBe(409);
      expect((await call("/billing/portal", {}, b.token, { paddleClient: client })).status).toBe(409);
      expect(portals).toEqual([]);
    });

    it("any 503 branch writes no log row either", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const a = await login("r14-log@example.com");
      const event = JSON.stringify({
        event_id: "evt_r14_noperiod", event_type: "subscription.created", occurred_at: new Date(now * 1000).toISOString(),
        data: { id: "sub_r14_noperiod", status: "active", customer_id: "ctm_r14_noperiod", customer: { email: "r14-log@example.com" },
                items: [{ price: { id: "pri_test_monthly" } }], custom_data: claimFor(a.accountId) },
      });
      expect((await sendPaddle(event)).status).toBe(503);
      expect(count("webhook_logs WHERE event_id = 'evt_r14_noperiod'")).toBe(0);
      expect(count("webhook_events WHERE event_id = 'evt_r14_noperiod'")).toBe(0);
      expect(count("subscriptions WHERE id = 'sub_r14_noperiod'")).toBe(0);
    });

    it("a redeemed ticket for X outranks an inferred row of Y: X's hard row, X cannot delete while it bills, Y's portal does not open it (codex review 11, case 2)", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const y = { ...(await login("r14-y@example.com")), email: "r14-y@example.com" };
      const x = { ...(await login("r14-x@example.com")), email: "r14-x@example.com" };
      // Y's row comes from an email match only.
      expect((await sendPaddle(payment({ id: "evt_r14_y", subscription: "sub_r14_t", customer: "ctm_r14_t", email: y.email }))).status).toBe(200);
      expect(row("sub_r14_t")).toEqual({ account_id: y.accountId, attribution: "inferred" });
      // Only a hard row's customer id opens the portal.
      expect((await call("/billing/portal", {}, y.token)).status).toBe(409);

      await redeemedCheckout(x.token);
      expect((await sendPaddle(payment({ id: "evt_r14_x", subscription: "sub_r14_t", customer: "ctm_r14_t", email: y.email,
                                         claim: x.accountId, offset: 1, update: true }))).status).toBe(200);
      expect(row("sub_r14_t")).toEqual({ account_id: x.accountId, attribution: "hard" });
      // The hard row keeps the customer id (revision 16); it was seen on Y as well, so X's portal stays closed.
      expect(customerOf("sub_r14_t")).toBe("ctm_r14_t");
      expect((await call("/billing/portal", {}, x.token)).status).toBe(409);

      // Y was tied to ctm_r14_t and Paddle bills under it: Y waits too (revision 16), until it is canceled.
      const yDelete = trackingPaddle();
      expect((await call("/account", { method: "DELETE" }, y.token, { paddleClient: yDelete })).status).toBe(409);
      const xDelete = trackingPaddle();
      const refused = await call("/account", { method: "DELETE" }, x.token, { paddleClient: xDelete });
      expect(refused.status).toBe(409);
      expect((await refused.json()).portal_url).toBeUndefined();
      expect(xDelete.canceled).toEqual([]);
      expect(yDelete.canceled).toEqual([]);
      paddleSays("sub_r14_t", "canceled", null, "ctm_r14_t");
      expect((await call("/account", { method: "DELETE" }, y.token, { paddleClient: yDelete })).status).toBe(200);
    });

    it("two subscriptions of one account and price with a redeemed ticket: 0006 leaves both inferred; both block the deletion, none is canceled (codex review 11, case 3)", async () => {
      const db = new DatabaseSync(":memory:");
      db.exec(migrations.slice(0, -1).join("\n"));
      db.prepare("INSERT INTO accounts (id, email, paddle_customer_id, created_at, updated_at) VALUES ('acc_two', 'two@example.com', NULL, 1, 1)").run();
      db.prepare(`INSERT INTO checkout_tickets (ticket_hash, account_id, price_id, plan, custom_data, expires_at, created_at, used_at, redeemed_source)
                  VALUES ('t_two', 'acc_two', 'pri_year', 'yearly', '{}', 9, 1, 2, 'web')`).run();
      const insertOld = db.prepare(`INSERT INTO subscriptions (id, account_id, source, paddle_customer_id, price_id, status, occurred_at, updated_at)
                                    VALUES (?, 'acc_two', 'paddle', NULL, 'pri_year', 'active', 1, 1)`);
      insertOld.run("sub_two_1");
      insertOld.run("sub_two_2");
      db.exec(migrations.at(-1));
      expect(db.prepare("SELECT id, attribution FROM subscriptions ORDER BY id").all().map((r) => ({ ...r })))
        .toEqual([{ id: "sub_two_1", attribution: "inferred" }, { id: "sub_two_2", attribution: "inferred" }]);

      const user = await login("r14-two@example.com");
      await redeemedCheckout(user.token);
      for (const id of ["sub_r14_two_1", "sub_r14_two_2"]) {
        env.DB.prepare(
          `INSERT INTO subscriptions (id, account_id, source, price_id, status, current_period_ends_at, occurred_at, updated_at)
           VALUES (?, ?, 'paddle', 'pri_test_monthly', 'active', ?, ?, ?)`,
        ).bind(id, user.accountId, new Date((now + 30 * DAY) * 1000).toISOString(), now, now).run();
      }
      const client = trackingPaddle();
      expect((await call("/account", { method: "DELETE" }, user.token, { paddleClient: client })).status).toBe(409);
      expect(client.canceled).toEqual([]);
      expect(count("subscriptions WHERE id IN ('sub_r14_two_1', 'sub_r14_two_2')")).toBe(2);
      expect(reasonOf("sub_r14_two_1")).toBeUndefined();
    });

    it("an open hard_conflict: no portal, no deletion, ordinary events keep it (codex review 11, case 4)", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(console, "error").mockImplementation(() => {});
      const a = { ...(await login("r14-fa@example.com")), email: "r14-fa@example.com" };
      const b = { ...(await login("r14-fb@example.com")), email: "r14-fb@example.com" };
      await redeemedCheckout(a.token);
      await redeemedCheckout(b.token);
      expect((await sendPaddle(payment({ id: "evt_r14_f1", subscription: "sub_r14_f", customer: "ctm_r14_f", email: a.email, claim: a.accountId }))).status).toBe(200);
      expect((await sendPaddle(payment({ id: "evt_r14_f2", subscription: "sub_r14_f", customer: "ctm_r14_f", email: b.email,
                                         claim: b.accountId, offset: 1, update: true }))).status).toBe(200);
      expect(reasonOf("sub_r14_f")).toBe("hard_conflict");
      // An ordinary event for the recorded owner does not close the conflict.
      expect((await sendPaddle(payment({ id: "evt_r14_f3", subscription: "sub_r14_f", customer: "ctm_r14_f", email: a.email,
                                         offset: 2, update: true }))).status).toBe(200);
      expect(reasonOf("sub_r14_f")).toBe("hard_conflict");
      expect((await call("/billing/portal", {}, a.token)).status).toBe(409);

      // A cannot delete while the conflict is open, even with the subscription canceled.
      const deleting = trackingPaddle();
      expect((await call("/account", { method: "DELETE" }, a.token, { paddleClient: deleting })).status).toBe(409);
      env.DB.prepare("UPDATE subscriptions SET status = 'canceled' WHERE id = 'sub_r14_f'").run();
      paddleSays("sub_r14_f", "canceled", null, paddleCustomerOf("sub_r14_f"));
      expect((await call("/account", { method: "DELETE" }, a.token, { paddleClient: deleting })).status).toBe(409);
      expect(deleting.canceled).toEqual([]);
      expect(count("accounts WHERE id = ?", a.accountId)).toBe(1);
      expect(reasonOf("sub_r14_f")).toBe("hard_conflict");
    });

    it("a person's resolved_at lifts the freeze: the next event clears the entry, the portal opens, the deletion waits only for the cancel", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(console, "error").mockImplementation(() => {});
      const a = { ...(await login("r14-ra@example.com")), email: "r14-ra@example.com" };
      const b = { ...(await login("r14-rb@example.com")), email: "r14-rb@example.com" };
      await redeemedCheckout(a.token);
      await redeemedCheckout(b.token);
      expect((await sendPaddle(payment({ id: "evt_r14_r1", subscription: "sub_r14_r", customer: "ctm_r14_r", email: a.email, claim: a.accountId }))).status).toBe(200);
      expect((await sendPaddle(payment({ id: "evt_r14_r2", subscription: "sub_r14_r", customer: "ctm_r14_r", email: b.email,
                                         claim: b.accountId, offset: 1, update: true }))).status).toBe(200);
      expect(reasonOf("sub_r14_r")).toBe("hard_conflict");
      env.DB.prepare("UPDATE paddle_unattributed SET resolved_at = ? WHERE subscription_id = 'sub_r14_r'").bind(now).run();
      expect((await sendPaddle(payment({ id: "evt_r14_r3", subscription: "sub_r14_r", customer: "ctm_r14_r", email: a.email,
                                         offset: 2, update: true }))).status).toBe(200);
      expect(reasonOf("sub_r14_r")).toBeUndefined();
      const { portals, client } = portalClient();
      expect((await call("/billing/portal", {}, a.token, { paddleClient: client })).status).toBe(200);
      expect(portals).toEqual(["ctm_r14_r"]);
      const deleting = trackingPaddle();
      expect((await call("/account", { method: "DELETE" }, a.token, { paddleClient: deleting })).status).toBe(409);
      env.DB.prepare("UPDATE subscriptions SET status = 'canceled' WHERE id = 'sub_r14_r'").run();
      paddleSays("sub_r14_r", "canceled", null, paddleCustomerOf("sub_r14_r"));
      expect((await call("/account", { method: "DELETE" }, a.token, { paddleClient: deleting })).status).toBe(200);
      expect(deleting.canceled).toEqual([]);
    });
  });
});

describe("revision 15: the server never cancels Paddle; deletion waits for the customer's cancel", () => {
  const subRow = (id) => env.DB.prepare("SELECT account_id, attribution, cancel_scheduled FROM subscriptions WHERE id = ?").bind(id).first();
  const reasonOf = (id) => env.DB.prepare("SELECT reason FROM paddle_unattributed WHERE subscription_id = ?").bind(id).first()?.reason;
  const ticketBindings = (accountId) => env.DB.prepare(
    "SELECT subscription_id FROM checkout_tickets WHERE account_id = ? ORDER BY subscription_id",
  ).bind(accountId).all().results.map((r) => r.subscription_id);
  function portalClient() {
    const portals = [];
    return { portals, client: { ...trackingPaddle(), async createPortal(id) { portals.push(id); return `https://example.invalid/portal/${id}`; } } };
  }

  it("an active subscription: 409 with the portal, no cancel call; a scheduled cancel lets the deletion through, undoing it blocks again (codex review 12, case 1)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const email = "r15-active@example.com";
    const { token, accountId } = await member(email);
    await uploaded(token);
    await redeemedCheckout(token);
    expect((await paddleSubscriptionCreated(email, "sub_r15_active", "evt_r15_a1", {}, claimFor(accountId))).status).toBe(200);
    expect(subRow("sub_r15_active")).toEqual({ account_id: accountId, attribution: "hard", cancel_scheduled: 0 });

    const { portals, client } = portalClient();
    const refused = await call("/account", { method: "DELETE" }, token, { paddleClient: client });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({
      error: "subscription_active",
      message: "请先在账单页取消订阅，再删除账户",
      portal_url: "https://example.invalid/portal/ctm_sub_r15_active",
    });
    expect(portals).toEqual(["ctm_sub_r15_active"]);
    expect(client.canceled).toEqual([]);
    expect(cloudRow(accountId)).toBeNull();

    // The customer schedules the cancel in the portal; Paddle reports it.
    const scheduled = { action: "cancel", effective_at: new Date((now + 30 * DAY) * 1000).toISOString() };
    now += 1;
    expect((await sendPaddle(paddleEventPayload("evt_r15_a2", "subscription.updated", {
      id: "sub_r15_active", status: "active", customer_id: "ctm_sub_r15_active", scheduled_change: scheduled,
    }))).status).toBe(200);
    expect(subRow("sub_r15_active").cancel_scheduled).toBe(1);
    // Then undoes it: billing again, deletion refused again.
    now += 1;
    expect((await sendPaddle(paddleEventPayload("evt_r15_a3", "subscription.updated", {
      id: "sub_r15_active", status: "active", customer_id: "ctm_sub_r15_active", scheduled_change: null,
    }))).status).toBe(200);
    expect(subRow("sub_r15_active").cancel_scheduled).toBe(0);
    expect((await call("/account", { method: "DELETE" }, token, { paddleClient: client })).status).toBe(409);

    // Scheduled again; a later transaction event carries no scheduled_change and keeps it.
    now += 1;
    expect((await sendPaddle(paddleEventPayload("evt_r15_a4", "subscription.updated", {
      id: "sub_r15_active", status: "active", customer_id: "ctm_sub_r15_active", scheduled_change: scheduled,
    }))).status).toBe(200);
    now += 1;
    expect((await sendPaddle(paddleEventPayload("evt_r15_a5", "transaction.completed", {
      id: "txn_r15_a5", subscription_id: "sub_r15_active", status: "completed", customer_id: "ctm_sub_r15_active",
      billing_period: { ends_at: new Date((now + 30 * DAY) * 1000).toISOString() },
    }))).status).toBe(200);
    expect(subRow("sub_r15_active").cancel_scheduled).toBe(1);
    now += 1;
    expect((await call("/account", { method: "DELETE" }, token, { paddleClient: client })).status).toBe(200);
    expect(client.canceled).toEqual([]);
    expect(count("accounts WHERE id = ?", accountId)).toBe(0);
    expect(count("deleted_paddle_subscriptions")).toBe(0);
  });

  it("an old redeemed ticket of the same price cannot claim a new subscription; a new ticket can (codex review 12, case 2)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const email = "r15-ticket@example.com";
    const { token, accountId } = await login(email);
    await redeemedCheckout(token);
    expect((await paddleSubscriptionCreated(email, "sub_r15_t1", "evt_r15_t1", {}, claimFor(accountId))).status).toBe(200);
    expect(subRow("sub_r15_t1").attribution).toBe("hard");
    expect(ticketBindings(accountId)).toEqual(["sub_r15_t1"]);

    // A second subscription of the same customer at the same price naming the account: the only ticket is bound to sub_r15_t1.
    expect((await sendPaddle(paddleEventPayload("evt_r15_t2", "subscription.created", {
      id: "sub_r15_t2", status: "active", customer_id: "ctm_sub_r15_t1", customer: { email }, custom_data: claimFor(accountId),
    }))).status).toBe(200);
    expect(subRow("sub_r15_t2")).toMatchObject({ account_id: accountId, attribution: "inferred" });
    expect(ticketBindings(accountId)).toEqual(["sub_r15_t1"]);
    // The bound ticket still proves its own subscription, even after a plan change.
    now += 1;
    expect((await sendPaddle(paddleEventPayload("evt_r15_t1_yearly", "subscription.updated", {
      id: "sub_r15_t1", status: "active", customer_id: "ctm_sub_r15_t1", custom_data: claimFor(accountId),
      items: [{ price: { id: "pri_test_yearly" } }],
    }))).status).toBe(200);
    expect(subRow("sub_r15_t1").attribution).toBe("hard");

    // A fresh checkout's ticket proves the next event of sub_r15_t2.
    await redeemedCheckout(token);
    now += 1;
    expect((await sendPaddle(paddleEventPayload("evt_r15_t2b", "subscription.updated", {
      id: "sub_r15_t2", status: "active", customer_id: "ctm_sub_r15_t1", custom_data: claimFor(accountId),
    }))).status).toBe(200);
    expect(subRow("sub_r15_t2").attribution).toBe("hard");
    expect(ticketBindings(accountId)).toEqual(["sub_r15_t1", "sub_r15_t2"]);
  });

  it("two subscriptions racing for one ticket: only one is bound, the other is retried and stays inferred", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const email = "r15-race@example.com";
    const { token, accountId } = await login(email);
    await redeemedCheckout(token);
    let second;
    const hooked = hookedEnv(
      (sql) => sql.includes("FROM checkout_tickets") && sql.includes("WHERE ticket_id = ?") && !sql.includes("UPDATE"),
      async () => {
        if (second) return;
        second = sendPaddle(paddleEventPayload("evt_r15_ry", "subscription.created", {
          id: "sub_r15_ry", status: "active", customer_id: "ctm_r15_race", customer: { email }, custom_data: claimFor(accountId),
        }));
        await second;
      },
    );
    const firstPayload = paddleEventPayload("evt_r15_rx", "subscription.created", {
      id: "sub_r15_rx", status: "active", customer_id: "ctm_r15_race", customer: { email }, custom_data: claimFor(accountId),
    });
    expect((await sendPaddle(firstPayload, {}, hooked)).status).toBe(503);
    expect((await second).status).toBe(200);
    expect(ticketBindings(accountId)).toEqual(["sub_r15_ry"]);
    expect(count("subscriptions WHERE id = 'sub_r15_rx'")).toBe(0);
    expect((await sendPaddle(firstPayload)).status).toBe(200);
    expect(subRow("sub_r15_rx").attribution).toBe("inferred");
    expect(subRow("sub_r15_ry").attribution).toBe("hard");
  });

  it("the portal closes when its customer id is on another account's row, or another subscription of it is in open conflict (codex review 12, case 3)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const email = "r15-portal@example.com";
    const { token, accountId } = await login(email);
    const other = await login("r15-portal-other@example.com");
    await redeemedCheckout(token);
    expect((await paddleSubscriptionCreated(email, "sub_r15_p", "evt_r15_p", {}, claimFor(accountId))).status).toBe(200);
    const { portals, client } = portalClient();
    expect((await call("/billing/portal", {}, token, { paddleClient: client })).status).toBe(200);
    expect(portals).toEqual(["ctm_sub_r15_p"]);

    // The same customer id on another account's subscription row (any attribution): closed.
    env.DB.prepare(
      `INSERT INTO subscriptions (id, account_id, source, paddle_customer_id, price_id, status, occurred_at, updated_at, attribution)
       VALUES ('sub_r15_p_other', ?, 'paddle', 'ctm_sub_r15_p', 'pri_test_monthly', 'canceled', ?, ?, 'inferred')`,
    ).bind(other.accountId, now, now).run();
    expect((await call("/billing/portal", {}, token, { paddleClient: client })).status).toBe(409);
    env.DB.prepare("DELETE FROM subscriptions WHERE id = 'sub_r15_p_other'").run();
    expect((await call("/billing/portal", {}, token, { paddleClient: client })).status).toBe(200);

    // A second hard row of the account with the same customer id, in open conflict: closed for the whole customer.
    env.DB.prepare(
      `INSERT INTO subscriptions (id, account_id, source, paddle_customer_id, price_id, status, occurred_at, updated_at, attribution)
       VALUES ('sub_r15_p2', ?, 'paddle', 'ctm_sub_r15_p', 'pri_test_monthly', 'active', ?, ?, 'hard')`,
    ).bind(accountId, now - 10, now).run();
    env.DB.prepare(
      `INSERT INTO paddle_unattributed (subscription_id, customer_id, first_seen_at, last_seen_at, event_id, reason)
       VALUES ('sub_r15_p2', 'ctm_sub_r15_p', ?, ?, 'evt_x', 'hard_conflict')`,
    ).bind(now, now).run();
    expect((await call("/billing/portal", {}, token, { paddleClient: client })).status).toBe(409);
    // The deletion's 409 offers no portal either.
    const refused = await call("/account", { method: "DELETE" }, token, { paddleClient: client });
    expect(refused.status).toBe(409);
    expect((await refused.json()).portal_url).toBeUndefined();
    env.DB.prepare("UPDATE paddle_unattributed SET resolved_at = ? WHERE subscription_id = 'sub_r15_p2'").bind(now).run();
    expect((await call("/billing/portal", {}, token, { paddleClient: client })).status).toBe(200);
    expect(portals).toEqual(["ctm_sub_r15_p", "ctm_sub_r15_p", "ctm_sub_r15_p"]);
  });

  it("deletion racing a webhook leaves no billing subscription on a deleted account (codex review 12, case 4)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    // The row lands between the deletion's read and its mark: the mark checks again and refuses.
    const first = await login("r15-rowwins@example.com");
    await redeemedCheckout(first.token);
    let landed;
    const beforeMark = hookedEnv(
      (sql) => sql.includes("AS cloud_rows"),
      async () => { if (!landed) landed = await paddleSubscriptionCreated("r15-rowwins@example.com", "sub_r15_rw", "evt_r15_rw", {}, claimFor(first.accountId)); },
    );
    const refused = await handleRequest(request("/account", { method: "DELETE" }, first.token), beforeMark, () => now,
                                        { emailSender, paddleClient: trackingPaddle() });
    expect(landed.status).toBe(200);
    expect(refused.status).toBe(409);
    expect(cloudRow(first.accountId)).toBeNull();
    expect(subRow("sub_r15_rw")).toMatchObject({ account_id: first.accountId, attribution: "hard" });

    // A deletion between the webhook's read and its write: the redeemed, still unbound checkout
    // refuses it (revision 16, checkout_pending), so the webhook lands on a live account.
    const second = await login("r15-markwins@example.com");
    await redeemedCheckout(second.token);
    let deleted;
    const afterRead = hookedEnv(
      (sql) => sql.includes("FROM cloud_accounts WHERE account_id = ? AND deleting_at IS NOT NULL"),
      async () => { if (!deleted) deleted = await call("/account", { method: "DELETE" }, second.token); },
    );
    const payload = paddleEventPayload("evt_r15_mw", "subscription.created", {
      id: "sub_r15_mw", status: "active", customer_id: "ctm_r15_mw", customer: { email: "r15-markwins@example.com" },
      custom_data: claimFor(second.accountId),
    });
    expect((await sendPaddle(payload, {}, afterRead)).status).toBe(200);
    expect(deleted.status).toBe(409);
    expect((await deleted.json()).error).toBe("checkout_pending");
    expect(cloudRow(second.accountId)).toBeNull();
    expect(subRow("sub_r15_mw")).toMatchObject({ account_id: second.accountId, attribution: "hard" });
  });

  it("a transaction-only row does not block the deletion", async () => {
    const { token, accountId } = await login("r15-txn@example.com");
    env.DB.prepare(
      `INSERT INTO subscriptions (id, account_id, source, price_id, status, occurred_at, updated_at, attribution)
       VALUES ('txn_r15_only', ?, 'paddle', 'pri_test_monthly', 'active', ?, ?, 'inferred')`,
    ).bind(accountId, now, now).run();
    expect((await call("/account", { method: "DELETE" }, token)).status).toBe(200);
  });
});

describe("revision 16: deletion asks Paddle, tickets by id, customer ids only added", () => {
  const subRow = (id) => env.DB.prepare(
    "SELECT account_id, attribution, paddle_customer_id, status, cancel_scheduled, current_period_ends_at FROM subscriptions WHERE id = ?",
  ).bind(id).first();
  const ticketOf = (ticketId) => env.DB.prepare("SELECT account_id, subscription_id FROM checkout_tickets WHERE ticket_id = ?").bind(ticketId).first();
  function portalClient() {
    const portals = [];
    return { portals, client: { ...trackingPaddle(), async createPortal(customerId) { portals.push(customerId); return `https://example.invalid/portal/${customerId}`; } } };
  }
  /** A Paddle event at now + offset seconds. */
  function at(offset, eventId, eventType, data) {
    return JSON.stringify({
      event_id: eventId,
      event_type: eventType,
      occurred_at: new Date((now + offset) * 1000).toISOString(),
      data: {
        items: [{ price: { id: "pri_test_monthly" } }],
        current_billing_period: { ends_at: new Date((now + 30 * DAY) * 1000).toISOString() },
        ...data,
      },
    });
  }

  it("checkout puts a ticket_id into custom_data; the ticket row and the redeem carry the same one", async () => {
    const { token, accountId } = await login("r16-ticket-id@example.com");
    const checkout = await (await call("/billing/checkout", { method: "POST", body: JSON.stringify({ plan: "monthly" }) }, token)).json();
    expect(checkout.custom_data).toEqual({ account_id: accountId, ticket_id: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect(ticketOf(checkout.custom_data.ticket_id)).toEqual({ account_id: accountId, subscription_id: null });
    const redeemed = await (await call("/billing/checkout/redeem", { method: "POST", body: JSON.stringify({ ticket: checkout.ticket }) })).json();
    expect(redeemed.custom_data).toEqual(checkout.custom_data);
  });

  it("codex review 13 case 1: a redeemed checkout whose webhook has not landed refuses the deletion; once it lands, Paddle's answer decides", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const email = "r16-late@example.com";
    const { token, accountId } = await member(email);
    const item = await uploaded(token);
    const customData = await redeemedCheckout(token);
    const client = trackingPaddle();
    const pending = await call("/account", { method: "DELETE" }, token, { paddleClient: client });
    expect(pending.status).toBe(409);
    expect(await pending.json()).toEqual({ error: "checkout_pending", message: "付款正在处理，请稍后再试" });
    expect(cloudRow(accountId)).toBeNull();
    expect(count("accounts WHERE id = ?", accountId)).toBe(1);
    expect(r2.objects.has(`u/${accountId}/${item.id}/original`)).toBe(true);

    // The late webhook lands on the live account and binds the ticket.
    now += 30;
    expect((await paddleSubscriptionCreated(email, "sub_r16_late", "evt_r16_late", {}, customData)).status).toBe(200);
    expect(subRow("sub_r16_late")).toMatchObject({ account_id: accountId, attribution: "hard" });
    expect(ticketOf(customData.ticket_id).subscription_id).toBe("sub_r16_late");
    // Paddle bills it: no deletion, so nothing is left billing a deleted account.
    now += 1;
    const billing = await call("/account", { method: "DELETE" }, token, { paddleClient: client });
    expect(billing.status).toBe(409);
    expect((await billing.json()).error).toBe("subscription_active");
    expect(client.lists).toContainEqual({ customerIds: ["ctm_sub_r16_late"] });
    expect(count("accounts WHERE id = ?", accountId)).toBe(1);
    paddleSays("sub_r16_late", "canceled", null, "ctm_sub_r16_late");
    expect((await call("/account", { method: "DELETE" }, token, { paddleClient: client })).status).toBe(200);
    expect(count("accounts WHERE id = ?", accountId)).toBe(0);
    // The customer id stays recorded under the deleted account, marked, nothing else kept.
    expect(env.DB.prepare("SELECT * FROM account_paddle_customers WHERE account_id = ?").bind(accountId).all().results)
      .toEqual([{ account_id: accountId, customer_id: "ctm_sub_r16_late", first_seen_at: expect.any(Number), account_deleted_at: now }]);
  });

  it("an abandoned checkout stops the deletion for 24 hours only", async () => {
    const { token, accountId } = await login("r16-abandoned@example.com");
    await redeemedCheckout(token);
    now += DAY - 1;
    expect((await (await call("/account", { method: "DELETE" }, token)).json()).error).toBe("checkout_pending");
    now += 2;
    expect((await call("/account", { method: "DELETE" }, token)).status).toBe(200);
    expect(count("accounts WHERE id = ?", accountId)).toBe(0);
  });

  it("codex review 13 case 2: an undone scheduled cancel that arrives out of order still blocks the deletion (Paddle reports it billing)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const email = "r16-undo@example.com";
    const { token, accountId } = await login(email);
    const customData = await redeemedCheckout(token);
    const base = { id: "sub_r16_undo", status: "active", customer_id: "ctm_r16_undo", customer: { email }, custom_data: customData };
    const scheduled = { action: "cancel", effective_at: new Date((now + 30 * DAY) * 1000).toISOString() };
    expect((await sendPaddle(at(0, "evt_r16_u0", "subscription.created", base))).status).toBe(200);
    expect((await sendPaddle(at(1, "evt_r16_u1", "subscription.updated", { ...base, scheduled_change: scheduled }))).status).toBe(200);
    // The undo (t+2) is delayed; a renewal transaction (t+3) lands first and keeps cancel_scheduled.
    expect((await sendPaddle(at(3, "evt_r16_u3", "transaction.completed", {
      id: "txn_r16_u3", subscription_id: "sub_r16_undo", status: "completed", customer_id: "ctm_r16_undo",
      billing_period: { ends_at: new Date((now + 30 * DAY) * 1000).toISOString() },
    }))).status).toBe(200);
    expect((await sendPaddle(at(2, "evt_r16_u2", "subscription.updated", { ...base, scheduled_change: null }))).status).toBe(200);
    // Locally it still looks scheduled to cancel ...
    expect(subRow("sub_r16_undo").cancel_scheduled).toBe(1);
    // ... but Paddle says it bills: refused.
    now += 10;
    const refused = await call("/account", { method: "DELETE" }, token);
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toBe("subscription_active");
    expect(cloudRow(accountId)).toBeNull();
    expect(count("accounts WHERE id = ?", accountId)).toBe(1);
  });

  it("codex review 13 case 3: only custom_data.ticket_id finds a ticket; an older redeemed ticket proves nothing", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const email = "r16-tid@example.com";
    const { token, accountId } = await login(email);
    const old = await redeemedCheckout(token);
    now += 3600;
    // No ticket_id: the redeemed, unbound ticket of the same account and price is not picked.
    expect((await sendPaddle(at(0, "evt_r16_t1", "subscription.created", {
      id: "sub_r16_t1", status: "active", customer_id: "ctm_r16_t", customer: { email }, custom_data: { account_id: accountId },
    }))).status).toBe(200);
    expect(subRow("sub_r16_t1")).toMatchObject({ account_id: accountId, attribution: "inferred" });
    expect(ticketOf(old.ticket_id).subscription_id).toBeNull();

    // A new checkout's ticket_id binds exactly its own subscription.
    const fresh = await redeemedCheckout(token);
    expect((await sendPaddle(at(1, "evt_r16_t2", "subscription.created", {
      id: "sub_r16_t2", status: "active", customer_id: "ctm_r16_t", customer: { email }, custom_data: fresh,
    }))).status).toBe(200);
    expect(subRow("sub_r16_t2").attribution).toBe("hard");
    expect(ticketOf(fresh.ticket_id).subscription_id).toBe("sub_r16_t2");
    expect(ticketOf(old.ticket_id).subscription_id).toBeNull();
    // That ticket bound to sub_r16_t2 proves nothing for sub_r16_t1.
    expect((await sendPaddle(at(2, "evt_r16_t1b", "subscription.updated", {
      id: "sub_r16_t1", status: "active", customer_id: "ctm_r16_t", customer: { email }, custom_data: fresh,
    }))).status).toBe(200);
    expect(subRow("sub_r16_t1").attribution).toBe("inferred");
    // A ticket_id with another account's account_id proves nothing either.
    const other = await login("r16-tid-other@example.com");
    expect((await sendPaddle(at(3, "evt_r16_t3", "subscription.created", {
      id: "sub_r16_t3", status: "active", customer_id: "ctm_r16_t3", customer: { email: "r16-tid-other@example.com" },
      custom_data: { account_id: other.accountId, ticket_id: old.ticket_id },
    }))).status).toBe(200);
    expect(subRow("sub_r16_t3")).toMatchObject({ account_id: other.accountId, attribution: "inferred" });
    expect(ticketOf(old.ticket_id).subscription_id).toBeNull();
  });

  it("codex review 13 case 4: a customer id shared by two accounts is recorded on both and closes both portals; no event writes it to NULL", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const a = await login("r16-share-a@example.com");
    const b = await login("r16-share-b@example.com");
    const aData = await redeemedCheckout(a.token);
    expect((await sendPaddle(at(0, "evt_r16_sa", "subscription.created", {
      id: "sub_r16_sa", status: "active", customer_id: "ctm_r16_shared", customer: { email: "r16-share-a@example.com" }, custom_data: aData,
    }))).status).toBe(200);
    const { portals, client } = portalClient();
    expect((await call("/billing/portal", {}, a.token, { paddleClient: client })).status).toBe(200);

    const bData = await redeemedCheckout(b.token);
    expect((await sendPaddle(at(1, "evt_r16_sb", "subscription.created", {
      id: "sub_r16_sb", status: "active", customer_id: "ctm_r16_shared", customer: { email: "r16-share-b@example.com" }, custom_data: bData,
    }))).status).toBe(200);
    expect(subRow("sub_r16_sb")).toMatchObject({ account_id: b.accountId, attribution: "hard", paddle_customer_id: "ctm_r16_shared" });
    expect(env.DB.prepare("SELECT account_id FROM account_paddle_customers WHERE customer_id = 'ctm_r16_shared' ORDER BY account_id")
      .all().results.map((entry) => entry.account_id)).toEqual([a.accountId, b.accountId].sort());
    // The portal shows every subscription of the customer: closed for both.
    expect((await call("/billing/portal", {}, a.token, { paddleClient: client })).status).toBe(409);
    expect((await call("/billing/portal", {}, b.token, { paddleClient: client })).status).toBe(409);
    expect(portals).toEqual(["ctm_r16_shared"]);
    // An event without a customer id keeps the row's.
    expect((await sendPaddle(at(2, "evt_r16_sb2", "subscription.updated", {
      id: "sub_r16_sb", status: "active", customer: { email: "r16-share-b@example.com" }, custom_data: bData,
    }))).status).toBe(200);
    expect(subRow("sub_r16_sb").paddle_customer_id).toBe("ctm_r16_shared");
    // B's deletion asks Paddle about the shared customer id and is refused while it bills.
    now += 10;
    const deleting = trackingPaddle();
    expect((await call("/account", { method: "DELETE" }, b.token, { paddleClient: deleting })).status).toBe(409);
    expect(deleting.lists).toContainEqual({ customerIds: ["ctm_r16_shared"] });
  });

  it("subscription.canceled without a billing period is taken as canceled now, 200 instead of 503", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const email = "r16-cancel-now@example.com";
    const { token, accountId } = await login(email);
    const customData = await redeemedCheckout(token);
    expect((await paddleSubscriptionCreated(email, "sub_r16_cn", "evt_r16_cn1", {}, customData)).status).toBe(200);
    expect(env.DB.prepare("SELECT plan FROM accounts WHERE id = ?").bind(accountId).first().plan).toBe("member");
    now += 60;
    const canceledAt = new Date(now * 1000).toISOString();
    const canceled = at(0, "evt_r16_cn2", "subscription.canceled", {
      id: "sub_r16_cn", status: "canceled", customer_id: "ctm_sub_r16_cn", canceled_at: canceledAt, current_billing_period: null,
    });
    expect((await sendPaddle(canceled)).status).toBe(200);
    expect(subRow("sub_r16_cn")).toMatchObject({ status: "canceled", current_period_ends_at: canceledAt });
    expect(env.DB.prepare("SELECT plan FROM accounts WHERE id = ?").bind(accountId).first().plan).toBe("free");
    now += 1;
    expect((await call("/account", { method: "DELETE" }, token)).status).toBe(200);
  });

  it("Paddle not answering: 503 billing_unavailable, no mark, nothing removed; the local canceled state does not let it through", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const email = "r16-down@example.com";
    const { token, accountId } = await member(email);
    const item = await uploaded(token);
    const customData = await redeemedCheckout(token);
    expect((await paddleSubscriptionCreated(email, "sub_r16_down", "evt_r16_down", {}, customData)).status).toBe(200);
    env.DB.prepare("UPDATE subscriptions SET status = 'canceled' WHERE id = 'sub_r16_down'").run();
    now += 1;
    const down = trackingPaddle({ listFails: true });
    const response = await call("/account", { method: "DELETE" }, token, { paddleClient: down });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "billing_unavailable" });
    expect(cloudRow(accountId)).toBeNull();
    expect(r2.objects.has(`u/${accountId}/${item.id}/original`)).toBe(true);
    // A mark from an earlier request is checked against Paddle again, in DELETE and in the cron.
    markDeleting(accountId);
    expect((await call("/account", { method: "DELETE" }, token, { paddleClient: down })).status).toBe(503);
    const stuck = await runScheduled(env, now + 2 * DAY, { paddleClient: down });
    expect(stuck.deletions_resumed).toBe(0);
    expect(count("accounts WHERE id = ?", accountId)).toBe(1);
  });

  it("a subscription row written after Paddle answered stops the mark itself", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const email = "r16-after-answer@example.com";
    const { token, accountId } = await login(email);
    let landed;
    const client = trackingPaddle({
      live: async () => {
        if (!landed) landed = await paddleSubscriptionCreated(email, "sub_r16_aa", "evt_r16_aa");
        return [];
      },
    });
    // The account has a customer id to ask about.
    env.DB.prepare("INSERT INTO account_paddle_customers (account_id, customer_id, first_seen_at) VALUES (?, 'ctm_sub_r16_aa', ?)")
      .bind(accountId, now).run();
    const response = await call("/account", { method: "DELETE" }, token, { paddleClient: client });
    expect(landed.status).toBe(200);
    expect(subRow("sub_r16_aa")).toMatchObject({ account_id: accountId });
    expect(response.status).toBe(409);
    expect((await response.json()).error).toBe("subscription_active");
    expect(cloudRow(accountId)).toBeNull();
  });
});

describe("revision 17: customer ids outlive the account, deletion asks by subscription id, membership per subscription", () => {
  function at(offset, eventId, eventType, data) {
    return JSON.stringify({
      event_id: eventId,
      event_type: eventType,
      occurred_at: new Date((now + offset) * 1000).toISOString(),
      data: {
        items: [{ price: { id: "pri_test_monthly" } }],
        current_billing_period: { ends_at: new Date((now + 30 * DAY) * 1000).toISOString() },
        ...data,
      },
    });
  }
  const accountRow = (id) => env.DB.prepare("SELECT plan, member_until FROM accounts WHERE id = ?").bind(id).first();

  it("codex review 14 case 1: one side of a shared customer id deletes its account; the other side's portal stays closed", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const a = await login("r17-share-a@example.com");
    const b = await login("r17-share-b@example.com");
    for (const [side, email, sub] of [[a, "r17-share-a@example.com", "sub_r17_sa"], [b, "r17-share-b@example.com", "sub_r17_sb"]]) {
      const customData = await redeemedCheckout(side.token);
      expect((await sendPaddle(at(0, `evt_${sub}`, "subscription.created", {
        id: sub, status: "active", customer_id: "ctm_r17_shared", customer: { email }, custom_data: customData,
      }))).status).toBe(200);
    }
    // Both canceled at Paddle, so A may leave.
    now += DAY + 1;
    paddleSays("sub_r17_sa", "canceled", null, "ctm_r17_shared");
    paddleSays("sub_r17_sb", "canceled", null, "ctm_r17_shared");
    expect((await call("/account", { method: "DELETE" }, a.token)).status).toBe(200);
    expect(count("accounts WHERE id = ?", a.accountId)).toBe(0);
    expect(env.DB.prepare("SELECT account_id, customer_id, account_deleted_at FROM account_paddle_customers WHERE account_id = ?")
      .bind(a.accountId).all().results).toEqual([{ account_id: a.accountId, customer_id: "ctm_r17_shared", account_deleted_at: now }]);
    // The portal would show A's billing history: still closed for B.
    const portals = [];
    const client = { ...trackingPaddle(), async createPortal(customerId) { portals.push(customerId); return "https://example.invalid/portal"; } };
    const portal = await call("/billing/portal", {}, b.token, { paddleClient: client });
    expect(portal.status).toBe(409);
    expect(portals).toEqual([]);
    // B's events still resolve to B alone (the deleted account is not an owner).
    expect((await sendPaddle(at(1, "evt_r17_sb2", "subscription.updated", {
      id: "sub_r17_sb", status: "canceled", customer_id: "ctm_r17_shared", customer: { email: "r17-share-b@example.com" },
    }))).status).toBe(200);
  });

  it("codex review 14 case 2: Paddle moved the subscription to a new customer id before any webhook; the GET by id still refuses the deletion", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const email = "r17-moved@example.com";
    const { token, accountId } = await login(email);
    const customData = await redeemedCheckout(token);
    expect((await paddleSubscriptionCreated(email, "sub_r17_moved", "evt_r17_moved", {}, customData)).status).toBe(200);
    const item = await uploaded(token);
    // At Paddle the subscription now sits under ctm_r17_new; the old customer id lists nothing.
    paddle.subscriptionsByCustomer.set("ctm_sub_r17_moved", []);
    paddleSays("sub_r17_moved", "active", null, "ctm_r17_new");
    now += DAY + 1;
    const client = trackingPaddle();
    const refused = await call("/account", { method: "DELETE" }, token, { paddleClient: client });
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toBe("subscription_active");
    expect(client.gets).toContain("sub_r17_moved");
    expect(count("accounts WHERE id = ?", accountId)).toBe(1);
    expect(r2.objects.has(`u/${accountId}/${item.id}/original`)).toBe(true);
    // A failed GET is not a clear answer.
    const down = trackingPaddle({ byId: async () => { throw new Error("paddle down"); } });
    const unavailable = await call("/account", { method: "DELETE" }, token, { paddleClient: down });
    expect(unavailable.status).toBe(503);
    expect(r2.objects.has(`u/${accountId}/${item.id}/original`)).toBe(true);
    // Canceled at Paddle: the deletion goes through.
    paddleSays("sub_r17_moved", "canceled", null, "ctm_r17_new");
    expect((await call("/account", { method: "DELETE" }, token)).status).toBe(200);
    expect(r2.objects.has(`u/${accountId}/${item.id}/original`)).toBe(false);
  });

  it("codex review 14 case 3: yearly active, monthly canceled without a billing period: still a member, the cron keeps the original", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const email = "r17-two@example.com";
    const { token, accountId } = await login(email);
    const yearlyEnds = new Date((now + 365 * DAY) * 1000).toISOString();
    const yearly = await redeemedCheckout(token);
    expect((await sendPaddle(at(0, "evt_r17_y", "subscription.created", {
      id: "sub_r17_y", status: "active", customer_id: "ctm_r17_two", customer: { email }, custom_data: yearly,
      items: [{ price: { id: "pri_test_yearly" } }], current_billing_period: { ends_at: yearlyEnds },
    }))).status).toBe(200);
    const monthly = await redeemedCheckout(token);
    expect((await sendPaddle(at(1, "evt_r17_m", "subscription.created", {
      id: "sub_r17_m", status: "active", customer_id: "ctm_r17_two", customer: { email }, custom_data: monthly,
    }))).status).toBe(200);
    const item = await uploaded(token);
    now += 60;
    expect((await sendPaddle(at(0, "evt_r17_m_cancel", "subscription.canceled", {
      id: "sub_r17_m", status: "canceled", customer_id: "ctm_r17_two", canceled_at: new Date(now * 1000).toISOString(),
      current_billing_period: null,
    }))).status).toBe(200);
    expect(env.DB.prepare("SELECT status FROM subscriptions WHERE id = 'sub_r17_m'").first().status).toBe("canceled");
    expect(accountRow(accountId)).toEqual({ plan: "member", member_until: yearlyEnds });
    expect(env.DB.prepare("SELECT plan, member_until FROM entitlements WHERE account_id = ? AND platform = 'desktop'").bind(accountId).first())
      .toEqual({ plan: "member", member_until: yearlyEnds });
    const me = await (await call("/me", {}, token)).json();
    expect(me.plan).toBe("member");

    // Day 31: the cron sees the yearly subscription and deletes nothing.
    await runScheduled(env, now + 31 * DAY);
    expect(r2.objects.has(`u/${accountId}/${item.id}/original`)).toBe(true);
    expect(cloudRow(accountId)?.notice_grace_ends_at ?? null).toBeNull();
    // Even if the account row were cut short, the cron recomputes from the subscription rows.
    env.DB.prepare("UPDATE accounts SET plan = 'free', member_until = ? WHERE id = ?")
      .bind(new Date(now * 1000).toISOString(), accountId).run();
    await runScheduled(env, now + 62 * DAY);
    expect(r2.objects.has(`u/${accountId}/${item.id}/original`)).toBe(true);
    expect(cloudRow(accountId)?.notice_grace_ends_at ?? null).toBeNull();
  });
});

describe("revision 18: cloud retention only grows; only a refund or revocation shortens it", () => {
  const appleChain = makeChain();
  const APPLE_PRODUCT = "io.github.lululynne.livingscrollpdf.ios.member.monthly";
  function appleNotify(type, accountId, original, expiresAt, renewal = {}) {
    const transaction = {
      transactionId: `tx_${crypto.randomUUID()}`, originalTransactionId: original, bundleId: env.APPLE_BUNDLE_ID,
      productId: APPLE_PRODUCT, expiresDate: expiresAt * 1000, appAccountToken: accountId, environment: "Sandbox",
      signedDate: now * 1000,
    };
    const payload = {
      notificationType: type, notificationUUID: crypto.randomUUID(), signedDate: now * 1000,
      data: {
        bundleId: env.APPLE_BUNDLE_ID, environment: "Sandbox",
        signedTransactionInfo: signJws(transaction, appleChain),
        signedRenewalInfo: signJws({ originalTransactionId: original, autoRenewStatus: 1, environment: "Sandbox", ...renewal }, appleChain),
      },
    };
    return handleRequest(request("/apple/notifications", { method: "POST", body: JSON.stringify({ signedPayload: signJws(payload, appleChain) }) }),
      env, () => now, { emailSender, paddleClient: paddle, appleRootDer: appleChain.rootDer });
  }
  const retain = (id) => env.DB.prepare("SELECT cloud_retain_until FROM accounts WHERE id = ?").bind(id).first().cloud_retain_until;
  const original = (accountId, itemId) => r2.objects.has(`u/${accountId}/${itemId}/original`);

  it("codex review 15 case 1: a yearly end held only by the old account row survives a monthly webhook; the cron keeps the original", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const email = "r18-legacy@example.com";
    const { token, accountId } = await login(email);
    const yearlyEnds = now + 365 * DAY;
    makeDesktopMember(accountId, yearlyEnds); // old entitlement: no subscription row
    const item = await uploaded(token);
    const monthly = await redeemedCheckout(token);
    expect((await sendPaddle(JSON.stringify({
      event_id: "evt_r18_monthly", event_type: "subscription.created", occurred_at: new Date(now * 1000).toISOString(),
      data: {
        id: "sub_r18_monthly", status: "active", customer_id: "ctm_r18_legacy", customer: { email }, custom_data: monthly,
        items: [{ price: { id: "pri_test_monthly" } }],
        current_billing_period: { ends_at: new Date((now + 30 * DAY) * 1000).toISOString() },
      },
    }))).status).toBe(200);
    expect(retain(accountId)).toBe(yearlyEnds);
    // Past the monthly end plus the 30 day grace: the yearly end still keeps the cloud.
    await runScheduled(env, now + 61 * DAY);
    expect(original(accountId, item.id)).toBe(true);
    expect(count("cloud_items WHERE account_id = ?", accountId)).toBe(1);
    // Past the yearly end plus the grace it goes.
    expect((await runScheduled(env, yearlyEnds + 30 * DAY + 1)).purged).toBe(0); // revision 19: to trash first
    expect(original(accountId, item.id)).toBe(false);
    expect(r2.trashKeysFor(accountId)).toHaveLength(1);
  });

  it("codex review 15 case 2 (revision 19: nothing is lost): an Apple renewal during the cron's first move stops it and every original comes back", async () => {
    const { token, accountId } = await login("r18-apple-race@example.com");
    expect((await appleNotify("SUBSCRIBED", accountId, "orig_r18_race", now + DAY)).status).toBe(200);
    expect((await call("/me", {}, token)).status).toBe(200);
    const ids = Array.from({ length: 120 }, (_, i) => `r18-item-${String(i).padStart(3, "0")}`);
    for (const id of ids) rawItem(accountId, id);
    now = START + DAY + 30 * DAY + 1;
    let calls = 0;
    const bucket = Object.create(r2);
    bucket.delete = async (keys) => {
      calls += 1;
      if (calls === 1) expect((await appleNotify("DID_RENEW", accountId, "orig_r18_race", now + 30 * DAY)).status).toBe(200);
      return r2.delete(keys);
    };
    vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await runScheduled({ ...env, SCROLL_CLOUD: bucket }, now);
    expect(result.purged).toBe(0);
    // The first batch of 25 was being deleted when the renewal came; it is copied back from trash.
    expect(ids.filter((id) => original(accountId, id))).toHaveLength(120);
    expect(r2.trashKeysFor(accountId)).toHaveLength(0);
    expect(count("cloud_items WHERE account_id = ? AND trashed_at IS NULL", accountId)).toBe(120);
    expect(cloudRow(accountId)).toMatchObject({ purge_claimed_at: null, purge_started_at: null, purge_aborted_at: now, trash_moving_at: null });
    // Later runs leave the renewed account alone.
    await runScheduled(env, now + DAY);
    expect(ids.filter((id) => original(accountId, id))).toHaveLength(120);
  });

  it("codex review 15 case 3: a 16 day Apple billing grace keeps the cloud 16 days longer after GRACE_PERIOD_EXPIRED", async () => {
    const { token, accountId } = await login("r18-grace@example.com");
    const expires = now + DAY;
    const graceEnds = expires + 16 * DAY;
    expect((await appleNotify("SUBSCRIBED", accountId, "orig_r18_grace", expires)).status).toBe(200);
    const item = await uploaded(token);
    now = expires + 60;
    expect((await appleNotify("DID_FAIL_TO_RENEW", accountId, "orig_r18_grace", expires, { gracePeriodExpiresDate: graceEnds * 1000 })).status).toBe(200);
    now = graceEnds + 60;
    expect((await appleNotify("GRACE_PERIOD_EXPIRED", accountId, "orig_r18_grace", expires, { autoRenewStatus: 0 })).status).toBe(200);
    // Membership shows the real end; the cloud keeps the grace end.
    expect(env.DB.prepare("SELECT plan, member_until FROM entitlements WHERE account_id = ? AND platform = 'ios'").bind(accountId).first())
      .toEqual({ plan: "free", member_until: new Date(expires * 1000).toISOString() });
    expect(retain(accountId)).toBe(graceEnds);
    await runScheduled(env, expires + 30 * DAY + 1);
    expect(original(accountId, item.id)).toBe(true);
    await runScheduled(env, graceEnds + 30 * DAY - 60);
    expect(original(accountId, item.id)).toBe(true);
    expect((await runScheduled(env, graceEnds + 30 * DAY + 1)).purged).toBe(0); // revision 19: to trash first
    expect(original(accountId, item.id)).toBe(false);
    expect(r2.trashKeysFor(accountId)).toHaveLength(1);
  });

  it("an Apple refund shortens retention to the refund; an expiry does not; a Paddle end stays", async () => {
    const { token, accountId } = await login("r18-refund@example.com");
    const expires = now + 30 * DAY;
    expect((await appleNotify("SUBSCRIBED", accountId, "orig_r18_refund", expires)).status).toBe(200);
    const item = await uploaded(token);
    expect(retain(accountId)).toBe(expires);
    now += DAY;
    const refundedAt = now;
    expect((await appleNotify("REFUND", accountId, "orig_r18_refund", expires)).status).toBe(200);
    expect(retain(accountId)).toBe(refundedAt);
    await runScheduled(env, refundedAt + 30 * DAY - 60);
    expect(original(accountId, item.id)).toBe(true);
    expect((await runScheduled(env, refundedAt + 30 * DAY + 1)).purged).toBe(0); // revision 19: to trash first
    expect(original(accountId, item.id)).toBe(false);
    expect(r2.trashKeysFor(accountId)).toHaveLength(1);

    // A refund does not drop the Paddle side, even one only an old account row held.
    const other = await login("r18-refund-paddle@example.com");
    now = START;
    makeDesktopMember(other.accountId, now + 365 * DAY);
    activePaddleSubscription(other.accountId, "sub_r18_refund");
    expect((await sendPaddle(JSON.stringify({
      event_id: "evt_r18_refund_paddle", event_type: "subscription.updated", occurred_at: new Date(now * 1000).toISOString(),
      data: {
        id: "sub_r18_refund", status: "active", customer_id: "ctm_r18_refund", custom_data: { account_id: other.accountId },
        items: [{ price: { id: "pri_test_monthly" } }],
        current_billing_period: { ends_at: new Date((now + 30 * DAY) * 1000).toISOString() },
      },
    }))).status).toBe(200);
    expect(retain(other.accountId)).toBe(now + 365 * DAY);
    expect((await appleNotify("SUBSCRIBED", other.accountId, "orig_r18_refund_b", now + 30 * DAY)).status).toBe(200);
    expect((await appleNotify("REVOKE", other.accountId, "orig_r18_refund_b", now + 30 * DAY)).status).toBe(200);
    expect(retain(other.accountId)).toBe(now + 365 * DAY);
  });
});

describe("revision 19: cleanup off by default, then trash first and delete 7 days later", () => {
  const offEnv = () => { const { CLOUD_PURGE_ENABLED, ...rest } = env; return rest; };
  const originalKey = (accountId, itemId) => `u/${accountId}/${itemId}/original`;
  const thumbKey = (accountId, itemId) => `u/${accountId}/${itemId}/thumb`;
  const trashedAt = (itemId) => env.DB.prepare("SELECT trashed_at FROM cloud_items WHERE id = ?").bind(itemId).first()?.trashed_at ?? null;

  /** A member until START + DAY with one item (original and thumb) in a dated share; the grace ends 30 days later. */
  async function lapsedAccount(email, items = 1) {
    const session = await member(email, START + DAY);
    const ids = [];
    for (let i = 0; i < items; i += 1) {
      const item = await uploaded(session.token, png(640, 4000, 64 + i));
      r2.objects.set(thumbKey(session.accountId, item.id), { bytes: new Uint8Array([7, i & 0xff]), httpMetadata: { contentType: "image/jpeg" } });
      ids.push(item.id);
    }
    const link = await share(session.token, ids.slice(0, 1), { expires_in: "30d" });
    const bytes = new Map([...r2.objects].filter(([key]) => key.startsWith(`u/${session.accountId}/`)).map(([key, value]) => [key, value.bytes.slice()]));
    return { ...session, ids, link, bytes, graceEnds: START + DAY + 30 * DAY };
  }

  /** Every original and thumb of the account is at its key with its bytes, and nothing is left in trash. */
  function expectRestored(lapsed) {
    for (const [key, bytes] of lapsed.bytes) expect(r2.objects.get(key)?.bytes, key).toEqual(bytes);
    expect(r2.trashKeysFor(lapsed.accountId)).toHaveLength(0);
    expect(count("cloud_items WHERE account_id = ? AND trashed_at IS NULL AND deleted_at IS NULL", lapsed.accountId)).toBe(lapsed.ids.length);
  }

  async function renewByPaddle(accountId, eventId) {
    const subscription = activePaddleSubscription(accountId, `sub_${eventId}`);
    const response = await sendPaddle(JSON.stringify({
      event_id: eventId,
      event_type: "transaction.completed",
      occurred_at: new Date((now + 1) * 1000).toISOString(),
      data: {
        id: `txn_${eventId}`, subscription_id: subscription, customer_id: `ctm_${eventId}`,
        items: [{ price: { id: "pri_test_monthly" } }],
        billing_period: { ends_at: new Date((now + 30 * DAY) * 1000).toISOString() },
      },
    }));
    expect(response.status).toBe(200);
  }

  it("with CLOUD_PURGE_ENABLED unset the cron still reminds and marks, but keeps every original and row", async () => {
    const lapsed = await lapsedAccount("r19-off@example.com", 2);
    const notices = [];
    const notifier = { async notifyCloudExpiry(notice) { notices.push(notice.stage); } };
    const logs = [];
    vi.spyOn(console, "log").mockImplementation((line) => { logs.push(String(line)); });
    now = lapsed.graceEnds - 7 * DAY;
    await runScheduled(offEnv(), now, { cloudNotifier: notifier });
    expect(notices).toEqual(["7d"]);
    expect(cloudRow(lapsed.accountId).notice_7d_at).toBe(now);
    for (const at of [lapsed.graceEnds + 1, lapsed.graceEnds + 8 * DAY, lapsed.graceEnds + 90 * DAY]) {
      now = at;
      expect((await runScheduled(offEnv(), now, { cloudNotifier: notifier })).purged).toBe(0);
    }
    for (const [key, bytes] of lapsed.bytes) expect(r2.objects.get(key)?.bytes).toEqual(bytes);
    expect(r2.trashKeysFor(lapsed.accountId)).toHaveLength(0);
    expect(count("cloud_items WHERE account_id = ? AND trashed_at IS NULL", lapsed.accountId)).toBe(2);
    expect(count("share_packages WHERE account_id = ?", lapsed.accountId)).toBe(1);
    expect(cloudRow(lapsed.accountId)).toMatchObject({ purge_claimed_at: null, purge_started_at: null });
    expect(logs.some((line) => line.includes("cloud_purge_disabled") && line.includes(lapsed.accountId))).toBe(true);
    // "0" or any other value is off as well.
    expect((await runScheduled({ ...env, CLOUD_PURGE_ENABLED: "0" }, now)).purged).toBe(0);
    expect(r2.keysFor(lapsed.accountId)).toHaveLength(4);
  });

  it("with it off, a purge left started by an earlier enabled run does not go on", async () => {
    const lapsed = await lapsedAccount("r19-off-started@example.com", 30);
    now = lapsed.graceEnds + 1;
    // Enabled: the first run's copy budget moves some batches, then the switch is turned off.
    expect((await runScheduled(env, now)).purged).toBe(0);
    const startedAt = cloudRow(lapsed.accountId).purge_started_at;
    expect(startedAt).toBe(now);
    const trashed = count("cloud_items WHERE account_id = ? AND trashed_at IS NOT NULL", lapsed.accountId);
    vi.spyOn(console, "log").mockImplementation(() => {});
    for (const at of [now + DAY, now + 8 * DAY, now + 30 * DAY]) expect((await runScheduled(offEnv(), at)).purged).toBe(0);
    expect(count("cloud_items WHERE account_id = ?", lapsed.accountId)).toBe(30);
    expect(count("cloud_items WHERE account_id = ? AND trashed_at IS NOT NULL", lapsed.accountId)).toBe(trashed);
    expect(r2.trashKeysFor(lapsed.accountId)).toHaveLength(trashed * 2);
  });

  it("enabled: stage one only moves to trash; stage two deletes 7 days later", async () => {
    const lapsed = await lapsedAccount("r19-two-stage@example.com", 2);
    const other = await member("r19-two-stage-member@example.com", START + 365 * DAY);
    const kept = await uploaded(other.token);
    now = lapsed.graceEnds + 1;
    const movedAt = now;
    expect((await runScheduled(env, now)).purged).toBe(0);
    expect(r2.keysFor(lapsed.accountId)).toHaveLength(0);
    const expected = lapsed.ids.flatMap((id) => [`trash/u/${lapsed.accountId}/${id}/${movedAt}/original`, `trash/u/${lapsed.accountId}/${id}/${movedAt}/thumb`]);
    expect(r2.trashKeysFor(lapsed.accountId).sort()).toEqual(expected.sort());
    for (const [key, bytes] of lapsed.bytes) {
      const [, , id, variant] = key.split("/");
      expect(r2.objects.get(`trash/u/${lapsed.accountId}/${id}/${movedAt}/${variant}`).bytes).toEqual(bytes);
    }
    for (const id of lapsed.ids) expect(trashedAt(id)).toBe(movedAt);
    expect(count("share_packages WHERE account_id = ?", lapsed.accountId)).toBe(1);
    expect(cloudRow(lapsed.accountId)).toMatchObject({ purge_started_at: movedAt, purge_claimed_at: null, trash_moving_at: null });

    // Still in trash just before the 7 days are up.
    expect((await runScheduled(env, movedAt + 7 * DAY - 60)).purged).toBe(0);
    expect(r2.trashKeysFor(lapsed.accountId)).toHaveLength(4);
    expect(count("cloud_items WHERE account_id = ?", lapsed.accountId)).toBe(2);

    now = movedAt + 7 * DAY;
    expect((await runScheduled(env, now)).purged).toBe(1);
    expect(r2.trashKeysFor(lapsed.accountId)).toHaveLength(0);
    expect(r2.keysFor(lapsed.accountId)).toHaveLength(0);
    expect(count("cloud_items WHERE account_id = ?", lapsed.accountId)).toBe(0);
    expect(count("share_packages WHERE account_id = ?", lapsed.accountId)).toBe(0);
    expect(cloudRow(lapsed.accountId)).toMatchObject({ purge_started_at: null, purge_claimed_at: null });
    expect(r2.keysFor(other.accountId)).toEqual([originalKey(other.accountId, kept.id)]);
  });

  it("a renewal inside the 7 days moves every original back, whole, and the cron leaves it alone", async () => {
    const lapsed = await lapsedAccount("r19-renew-trash@example.com", 3);
    now = lapsed.graceEnds + 1;
    expect((await runScheduled(env, now)).purged).toBe(0);
    expect(r2.keysFor(lapsed.accountId)).toHaveLength(0);
    now += 3 * DAY;
    await renewByPaddle(lapsed.accountId, "evt_r19_trash");
    expectRestored(lapsed);
    expect(cloudRow(lapsed.accountId)).toMatchObject({ purge_started_at: null, purge_claimed_at: null });
    expect(count("share_items")).toBe(1);
    const download = await call(`/cloud/items/${lapsed.ids[0]}/download`, {}, lapsed.token);
    expect(download.status).toBe(200);
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(lapsed.bytes.get(originalKey(lapsed.accountId, lapsed.ids[0])));
    for (const at of [now + DAY, now + 8 * DAY]) expect((await runScheduled(env, at)).purged).toBe(0);
    expectRestored(lapsed);
  });

  it("an Apple renewal inside the 7 days restores as well", async () => {
    const appleChain = makeChain();
    const lapsed = await lapsedAccount("r19-apple@example.com", 2);
    now = lapsed.graceEnds + 1;
    expect((await runScheduled(env, now)).purged).toBe(0);
    now += DAY;
    const transaction = {
      transactionId: "tx_r19", originalTransactionId: "orig_r19", bundleId: env.APPLE_BUNDLE_ID,
      productId: "io.github.lululynne.livingscrollpdf.ios.member.monthly", expiresDate: (now + 30 * DAY) * 1000,
      appAccountToken: lapsed.accountId, environment: "Sandbox", signedDate: now * 1000,
    };
    const payload = {
      notificationType: "SUBSCRIBED", notificationUUID: crypto.randomUUID(), signedDate: now * 1000,
      data: {
        bundleId: env.APPLE_BUNDLE_ID, environment: "Sandbox",
        signedTransactionInfo: signJws(transaction, appleChain),
        signedRenewalInfo: signJws({ originalTransactionId: "orig_r19", autoRenewStatus: 1, environment: "Sandbox" }, appleChain),
      },
    };
    vi.spyOn(console, "log").mockImplementation(() => {});
    const response = await handleRequest(request("/apple/notifications", { method: "POST", body: JSON.stringify({ signedPayload: signJws(payload, appleChain) }) }),
      env, () => now, { emailSender, paddleClient: paddle, appleRootDer: appleChain.rootDer });
    expect(response.status).toBe(200);
    expectRestored(lapsed);
  });

  it("a renewal while a batch is being copied to trash: the batch stays whole and nothing is left in trash", async () => {
    const lapsed = await lapsedAccount("r19-mid-copy@example.com", 30);
    now = lapsed.graceEnds + 1;
    let puts = 0;
    r2.onPut = async (key) => {
      if (!key.startsWith("trash/")) return;
      puts += 1;
      if (puts === 7) { r2.onPut = null; await renewByPaddle(lapsed.accountId, "evt_r19_mid_copy"); }
    };
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await runScheduled(env, now)).purged).toBe(0);
    expect(puts).toBe(7);
    expectRestored(lapsed);
    expect(cloudRow(lapsed.accountId)).toMatchObject({ purge_started_at: null, purge_claimed_at: null, trash_moving_at: null });
  });

  it("a renewal while the originals of a batch are being deleted: the batch is copied back before the lease ends", async () => {
    const lapsed = await lapsedAccount("r19-mid-delete@example.com", 30);
    now = lapsed.graceEnds + 1;
    let hit = false;
    const bucket = Object.create(r2);
    bucket.delete = async (keys) => {
      const list = [].concat(keys);
      if (!hit && list.some((key) => key.startsWith("u/"))) {
        hit = true;
        // Half the batch is gone when the renewal lands; its restore sees the lease and keeps the trash copies.
        await r2.delete(list.slice(0, 25));
        await renewByPaddle(lapsed.accountId, "evt_r19_mid_delete");
        expect(r2.trashKeysFor(lapsed.accountId).length).toBeGreaterThan(0);
        return r2.delete(list.slice(25));
      }
      return r2.delete(keys);
    };
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await runScheduled({ ...env, SCROLL_CLOUD: bucket }, now)).purged).toBe(0);
    expect(hit).toBe(true);
    expectRestored(lapsed);
    expect(cloudRow(lapsed.accountId)).toMatchObject({ purge_started_at: null, trash_moving_at: null });
  });

  it("a restore that fails is retried by the cron until every original is back", async () => {
    const lapsed = await lapsedAccount("r19-retry@example.com", 2);
    now = lapsed.graceEnds + 1;
    expect((await runScheduled(env, now)).purged).toBe(0);
    now += DAY;
    const errors = [];
    vi.spyOn(console, "error").mockImplementation((line) => { errors.push(String(line)); });
    r2.failGet = new Error("r2 get down");
    await renewByPaddle(lapsed.accountId, "evt_r19_retry");
    expect(errors.some((line) => line.includes("cloud_restore_failed"))).toBe(true);
    expect(r2.keysFor(lapsed.accountId)).toHaveLength(0);
    expect(r2.trashKeysFor(lapsed.accountId)).toHaveLength(4);
    expect(count("cloud_items WHERE account_id = ? AND trashed_at IS NOT NULL", lapsed.accountId)).toBe(2);
    // Still failing: the cron keeps everything in trash and tries again next time.
    expect((await runScheduled(env, now + 60)).restored).toBe(0);
    expect(r2.trashKeysFor(lapsed.accountId)).toHaveLength(4);
    r2.failGet = null;
    // Well past the 7 days: a stopped cleanup is never finished, only restored.
    expect((await runScheduled(env, now + 10 * DAY)).restored).toBe(2);
    expectRestored(lapsed);
  });

  it("a restore keeps an item the customer deleted deleted, and account deletion removes trash too", async () => {
    const lapsed = await lapsedAccount("r19-deleted@example.com", 2);
    const gone = await lapsedAccount("r19-delete-account@example.com", 1);
    now = lapsed.graceEnds + 1;
    expect((await runScheduled(env, now)).purged).toBe(0);
    env.DB.prepare("UPDATE cloud_items SET deleted_at = ? WHERE id = ?").bind(now, lapsed.ids[1]).run();
    now += DAY;
    await renewByPaddle(lapsed.accountId, "evt_r19_deleted");
    expect(r2.objects.has(originalKey(lapsed.accountId, lapsed.ids[0]))).toBe(true);
    expect(r2.objects.has(originalKey(lapsed.accountId, lapsed.ids[1]))).toBe(false);
    expect(r2.trashKeysFor(lapsed.accountId)).toHaveLength(0);

    expect(r2.trashKeysFor(gone.accountId)).toHaveLength(2);
    expect((await call("/account", { method: "DELETE" }, gone.token)).status).toBe(200);
    expect(r2.trashKeysFor(gone.accountId)).toHaveLength(0);
  });
});
