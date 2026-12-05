import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import worker, { handleRequest, serverDayFor } from "../src/index.ts";
import { hashSecret } from "../src/crypto.ts";
import { FakeEmailSender } from "../src/email.ts";
import { FakePaddleClient, FetchPaddleClient } from "../src/paddle.ts";
import {
  APPLE_CERT_MAX_DER_BYTES,
  APPLE_JWS_MAX_CHARS,
  APPLE_ROOT_CA_G3_DER,
  APPLE_ROOT_CA_G3_SHA256,
  certificateSignedBy,
  parseCertificate,
  verifyAppleSignedPayload,
} from "../src/apple.ts";
import { checkBindCount } from "./d1-limit.js";
import { makeChain, signJws, tamperJws } from "./apple-chain.js";

class Prepared {
  constructor(db, sql, values = []) {
    this.db = db;
    this.sql = sql;
    this.values = values;
  }
  bind(...values) { checkBindCount(this.sql, values); return new Prepared(this.db, this.sql, values); }
  run() {
    const result = this.db.prepare(this.sql).run(...this.values);
    return { success: true, meta: { changes: Number(result.changes) } };
  }
  first() {
    return this.db.prepare(this.sql).get(...this.values) ?? null;
  }
  all() {
    return { results: this.db.prepare(this.sql).all(...this.values), success: true, meta: { changes: 0 } };
  }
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

const env = {
  DB: new LocalD1(),
  SESSION_PEPPER: "test-session-pepper",
  PADDLE_WEBHOOK_SECRET: "test-paddle-secret",
  PADDLE_API_KEY: "test-paddle-api-key",
  PADDLE_API_BASE: "https://sandbox-api.paddle.com",
  PADDLE_MONTHLY_PRICE_ID: "pri_test_monthly",
  PADDLE_YEARLY_PRICE_ID: "pri_test_yearly",
  WEB_ORIGIN: "https://scroll.mymomentsmaker.com",
  EMAIL_FROM: "no-reply@example.invalid",
  AUTH_REQUEST_LIMIT: "5",
  AUTH_REQUEST_WINDOW_SECONDS: "900",
  APPLE_BUNDLE_ID: "io.github.lululynne.livingscrollpdf.ios",
  APPLE_ENVIRONMENTS: "Sandbox,Production",
};

const emailSender = new FakeEmailSender();
const paddle = new FakePaddleClient();
let now = Math.floor(Date.parse("2026-11-24T16:00:00.000Z") / 1000);
const migrations = readdirSync(new URL("../migrations", import.meta.url))
  .filter((name) => name.endsWith(".sql"))
  .sort()
  .map((name) => readFileSync(new URL(`../migrations/${name}`, import.meta.url), "utf8"));
env.DB.exec(migrations.join("\n"));

function request(path, init = {}, token) {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  if (token) headers.set("Authorization", `Bearer ${token}`);
  return new Request(`https://api.example.invalid${path}`, { ...init, headers });
}

const testChain = makeChain();

async function call(path, init = {}, token, services = {}) {
  return handleRequest(request(path, init, token), env, () => now, { emailSender, paddleClient: paddle, ...services });
}

function appleCall(path, init = {}, token) {
  return call(path, init, token, { appleRootDer: testChain.rootDer });
}

async function body(response) { return response.json(); }

async function clear() {
  env.DB.batch([
    env.DB.prepare("DELETE FROM apple_notifications"),
    env.DB.prepare("DELETE FROM deleted_apple_transactions"),
    env.DB.prepare("DELETE FROM entitlements"),
    env.DB.prepare("DELETE FROM deleted_paddle_subscriptions"),
    env.DB.prepare("DELETE FROM reconcile_events"),
    env.DB.prepare("DELETE FROM usage_events"),
    env.DB.prepare("DELETE FROM usage_daily"),
    env.DB.prepare("DELETE FROM checkout_tickets"),
    env.DB.prepare("DELETE FROM subscriptions"),
    env.DB.prepare("DELETE FROM account_paddle_customers"),
    env.DB.prepare("DELETE FROM webhook_logs"),
    env.DB.prepare("DELETE FROM webhook_events"),
    env.DB.prepare("DELETE FROM sessions"),
    env.DB.prepare("DELETE FROM auth_codes"),
    env.DB.prepare("DELETE FROM rate_limits"),
    env.DB.prepare("DELETE FROM accounts"),
  ]);
  emailSender.messages.splice(0);
  paddle.portals.splice(0);
  paddle.customerEmails.clear();
  paddle.subscriptionsByCustomer.clear();
  paddle.subscriptionsById.clear();
  paddle.listFailure = null;
  paddle.listCalls.splice(0);
  now = Math.floor(Date.parse("2026-11-24T16:00:00.000Z") / 1000);
}

beforeEach(clear);

async function login(email = "person@example.com") {
  expect((await call("/auth/request-code", { method: "POST", body: JSON.stringify({ email }) })).status).toBe(200);
  const code = emailSender.messages.at(-1).code;
  const verified = await call("/auth/verify", { method: "POST", body: JSON.stringify({ email, code }) });
  expect(verified.status).toBe(200);
  return (await body(verified)).session_token;
}

async function sign(payload, timestamp = now) {
  const encoder = new TextEncoder();
  const prefix = encoder.encode(`${timestamp}:`);
  const data = encoder.encode(payload);
  const signed = new Uint8Array(prefix.length + data.length);
  signed.set(prefix); signed.set(data, prefix.length);
  const key = await crypto.subtle.importKey("raw", encoder.encode(env.PADDLE_WEBHOOK_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, signed));
  return `ts=${timestamp};h1=${[...mac].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

function event(overrides = {}) {
  const data = {
    id: "sub_test",
    customer_id: "ctm_test",
    items: [{ price: { id: "pri_test_monthly" } }],
    billing_period: { ends_at: new Date((now + 30 * 86400) * 1000).toISOString() },
    ...overrides,
  };
  // A transaction of a subscription names it in subscription_id (revision 16: only that binds a ticket).
  if (!("subscription_id" in overrides) && String(data.id).startsWith("sub_")) data.subscription_id = data.id;
  return {
    event_id: `evt_${crypto.randomUUID()}`,
    event_type: "transaction.completed",
    occurred_at: new Date(now * 1000).toISOString(),
    data,
  };
}

function subscriptionEvent(eventType, overrides = {}) {
  return {
    event_id: `evt_${crypto.randomUUID()}`,
    event_type: eventType,
    occurred_at: new Date(now * 1000).toISOString(),
    data: {
      id: "sub_test",
      status: "trialing",
      customer_id: "ctm_test",
      items: [{ price: { id: "pri_test_monthly" } }],
      current_billing_period: { ends_at: new Date((now + 30 * 86400) * 1000).toISOString() },
      ...overrides,
    },
  };
}

describe("account, auth, quota, billing, and deletion", () => {
  it("resolves the Paddle portal overview URL and keeps legacy response shapes", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      data: {
        urls: {
          general: { overview: "https://sandbox-customer-portal.paddle.com/cpl_test?action=overview&token=test" },
          subscriptions: [{ id: "sub_test", cancel_subscription: "https://example.invalid/cancel" }],
        },
      },
    }), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const client = new FetchPaddleClient("test-paddle-api-key", "https://sandbox-api.paddle.com");
      await expect(client.createPortal("ctm_test")).resolves.toBe("https://sandbox-customer-portal.paddle.com/cpl_test?action=overview&token=test");
      expect(fetchMock).toHaveBeenCalledWith(
        "https://sandbox-api.paddle.com/customers/ctm_test/portal-sessions",
        expect.objectContaining({ method: "POST" }),
      );

      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ data: { urls: { general: "https://example.invalid/legacy-general" } } }), { status: 200 }));
      await expect(client.createPortal("ctm_legacy")).resolves.toBe("https://example.invalid/legacy-general");

      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ data: { url: "https://example.invalid/legacy-url" } }), { status: 200 }));
      await expect(client.createPortal("ctm_legacy-url")).resolves.toBe("https://example.invalid/legacy-url");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("lists Paddle subscriptions by customer id across pages and refuses a next page off the API base (revision 16)", async () => {
    const base = "https://sandbox-api.paddle.com";
    const page = (data, next) => new Response(JSON.stringify({ data, meta: { pagination: { has_more: !!next, next: next ?? null } } }), { status: 200 });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(page([{ id: "sub_a", status: "active", scheduled_change: { action: "cancel" } }], `${base}/subscriptions?after=sub_a`))
      .mockResolvedValueOnce(page([{ id: "sub_b", status: "paused", scheduled_change: null }]));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const client = new FetchPaddleClient("test-paddle-api-key", base);
      await expect(client.listSubscriptions({ customerIds: ["ctm_1", "ctm_2"] })).resolves.toEqual([
        { id: "sub_a", status: "active", scheduledChange: "cancel" },
        { id: "sub_b", status: "paused", scheduledChange: null },
      ]);
      const first = new URL(fetchMock.mock.calls[0][0]);
      expect(first.pathname).toBe("/subscriptions");
      expect(first.searchParams.get("customer_id")).toBe("ctm_1,ctm_2");
      expect(first.searchParams.get("status")).toBe("active,trialing,past_due,paused");
      expect(fetchMock.mock.calls[1][0]).toBe(`${base}/subscriptions?after=sub_a`);

      fetchMock.mockResolvedValueOnce(page([], "https://elsewhere.invalid/subscriptions?after=x"));
      await expect(client.listSubscriptions({ subscriptionIds: ["sub_x"] })).rejects.toThrow(/api base/);
      fetchMock.mockResolvedValueOnce(new Response("{}", { status: 500 }));
      await expect(client.listSubscriptions({ subscriptionIds: ["sub_x"] })).rejects.toThrow(/500/);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("gets one Paddle subscription by id in any status; a non-2xx or a mismatched answer throws (revision 17)", async () => {
    const base = "https://sandbox-api.paddle.com";
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: { id: "sub_a", status: "canceled", scheduled_change: null } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: { id: "sub_b", status: "active", scheduled_change: { action: "cancel" } } }), { status: 200 }))
      .mockResolvedValueOnce(new Response("{}", { status: 404 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: { id: "sub_other", status: "active" } }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const client = new FetchPaddleClient("test-paddle-api-key", base);
      await expect(client.getSubscription("sub_a")).resolves.toEqual({ id: "sub_a", status: "canceled", scheduledChange: null });
      expect(fetchMock.mock.calls[0][0]).toBe(`${base}/subscriptions/sub_a`);
      await expect(client.getSubscription("sub_b")).resolves.toEqual({ id: "sub_b", status: "active", scheduledChange: "cancel" });
      await expect(client.getSubscription("sub_gone")).rejects.toThrow(/404/);
      await expect(client.getSubscription("sub_c")).rejects.toThrow(/malformed/);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("verifies codes, stores a session hash, renews, and logs out", async () => {
    const requested = await call("/auth/request-code", { method: "POST", body: JSON.stringify({ email: "Person@Example.com" }) });
    expect(await body(requested)).toEqual({ ok: true });
    const code = emailSender.messages[0].code;
    expect((await call("/auth/verify", { method: "POST", body: JSON.stringify({ email: "person@example.com", code: "000000" }) })).status).toBe(400);
    const verified = await call("/auth/verify", { method: "POST", body: JSON.stringify({ email: "person@example.com", code }) });
    const token = (await body(verified)).session_token;
    expect(env.DB.prepare("SELECT token_hash FROM sessions").first().token_hash).not.toBe(token);
    expect((await body(await call("/me", {}, token))).email).toBe("person@example.com");
    expect((await call("/auth/logout", { method: "POST" }, token)).status).toBe(200);
    expect((await call("/me", {}, token)).status).toBe(401);
  });

  it("enforces code attempts, expiry, and email/IP request limits", async () => {
    await call("/auth/request-code", { method: "POST", body: JSON.stringify({ email: "wrong@example.com" }) });
    for (let index = 0; index < 5; index += 1) await call("/auth/verify", { method: "POST", body: JSON.stringify({ email: "wrong@example.com", code: "000000" }) });
    expect((await call("/auth/verify", { method: "POST", body: JSON.stringify({ email: "wrong@example.com", code: "000000" }) })).status).toBe(429);
    await call("/auth/request-code", { method: "POST", body: JSON.stringify({ email: "expired@example.com" }) });
    now += 601;
    expect((await body(await call("/auth/verify", { method: "POST", headers: { "CF-Connecting-IP": "198.51.100.2" }, body: JSON.stringify({ email: "expired@example.com", code: emailSender.messages.at(-1).code }) }))).error).toBe("code_expired");
    for (let index = 0; index < 5; index += 1) await call("/auth/request-code", { method: "POST", headers: { "CF-Connecting-IP": "198.51.100.1" }, body: JSON.stringify({ email: `limit${index}@example.com` }) });
    expect((await call("/auth/request-code", { method: "POST", headers: { "CF-Connecting-IP": "198.51.100.1" }, body: JSON.stringify({ email: "limit5@example.com" }) })).status).toBe(429);
  });

  it("uses the Shanghai day, counts captures idempotently, blocks the sixth, and reconciles offline events without charging", async () => {
    expect(serverDayFor(Date.parse("2026-11-24T15:59:59Z") / 1000)).toBe("2026-11-24");
    expect(serverDayFor(Date.parse("2026-11-24T16:00:00Z") / 1000)).toBe("2026-11-25");
    const token = await login("quota@example.com");
    for (let index = 0; index < 5; index += 1) expect((await call("/usage/consume", { method: "POST", body: JSON.stringify({ capture_id: `capture-${index}` }) }, token)).status).toBe(200);
    expect((await call("/usage/consume", { method: "POST", body: JSON.stringify({ capture_id: "capture-0" }) }, token)).status).toBe(200);
    expect((await call("/usage/consume", { method: "POST", body: JSON.stringify({ capture_id: "capture-5" }) }, token)).status).toBe(429);
    now += 86400;
    const reconciled = await call("/usage/reconcile", { method: "POST", body: JSON.stringify({ events: [{ capture_id: "offline-1", at: "2026-11-24T15:59:00Z" }, { capture_id: "offline-1", at: "2026-11-24T15:59:00Z" }] }) }, token);
    expect((await body(reconciled)).me.today_used).toBe(0);
    expect(env.DB.prepare("SELECT COUNT(*) AS count FROM reconcile_events").first().count).toBe(1);
  });

  it("accepts and rejects Paddle signatures, handles idempotency and ordering, status events, and unknown prices", async () => {
    const token = await login("billing@example.com");
    const account = env.DB.prepare("SELECT id FROM accounts WHERE email = 'billing@example.com'").first();
    const checkout = await body(await call("/billing/checkout", { method: "POST", body: JSON.stringify({ plan: "monthly" }) }, token));
    expect((await call("/billing/checkout/redeem", { method: "POST", body: JSON.stringify({ ticket: checkout.ticket, source: "test-webhook" }) })).status).toBe(200);
    const first = event({ custom_data: checkout.custom_data });
    const payload = JSON.stringify(first);
    expect((await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await sign(payload) }, body: payload })).status).toBe(200);
    expect((await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await sign(payload) }, body: payload })).status).toBe(200);
    now += 1;
    const transaction = event({ id: "txn_real", subscription_id: "sub_real", custom_data: checkout.custom_data });
    const transactionPayload = JSON.stringify(transaction);
    expect((await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await sign(transactionPayload) }, body: transactionPayload })).status).toBe(200);
    expect(env.DB.prepare("SELECT id FROM subscriptions WHERE account_id = ? AND id = 'sub_real'").bind(account.id).first().id).toBe("sub_real");
    expect((await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await sign(payload, now - 301) }, body: payload })).status).toBe(401);
    const old = { ...first, event_id: "evt_old", occurred_at: new Date((now - 100) * 1000).toISOString(), data: { ...first.data, billing_period: { ends_at: new Date((now + 2 * 86400) * 1000).toISOString() } } };
    const oldPayload = JSON.stringify(old);
    await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await sign(oldPayload, now - 100) }, body: oldPayload });
    expect(Date.parse(env.DB.prepare("SELECT member_until FROM accounts WHERE id = ?").bind(account.id).first().member_until) / 1000).toBeGreaterThan(now + 20 * 86400);
    for (const [index, type] of ["subscription.canceled", "subscription.past_due"].entries()) {
      const statusEvent = { event_id: `evt_status_${index}`, event_type: type, occurred_at: new Date((now + index + 1) * 1000).toISOString(), data: { id: `sub_status_${index}`, custom_data: checkout.custom_data, items: [{ price: { id: "pri_test_monthly" } }], current_billing_period: { ends_at: new Date((now + 3 * 86400) * 1000).toISOString() } } };
      const statusPayload = JSON.stringify(statusEvent);
      await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await sign(statusPayload, now + index + 1) }, body: statusPayload });
    }
    const unknown = event({ id: "txn_unknown", custom_data: checkout.custom_data, items: [{ price: { id: "pri_unknown" } }] });
    const unknownPayload = JSON.stringify(unknown);
    expect((await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await sign(unknownPayload) }, body: unknownPayload })).status).toBe(200);
    expect(env.DB.prepare("SELECT kind FROM webhook_logs WHERE kind = 'unknown_price'").first().kind).toBe("unknown_price");
    void token;
  });

  it("uses active for transaction-only rows and keeps a trialing status after completion", async () => {
    const token = await login("trialing-transaction@example.com");
    const account = env.DB.prepare("SELECT id FROM accounts WHERE email = 'trialing-transaction@example.com'").first();
    const checkout = await body(await call("/billing/checkout", { method: "POST", body: JSON.stringify({ plan: "monthly" }) }, token));
    expect((await call("/billing/checkout/redeem", { method: "POST", body: JSON.stringify({ ticket: checkout.ticket, source: "test-trialing" }) })).status).toBe(200);

    const transactionOnly = event({
      id: "txn_only",
      subscription_id: "sub_transaction_only",
      status: "completed",
      custom_data: checkout.custom_data,
    });
    const transactionOnlyPayload = JSON.stringify(transactionOnly);
    expect((await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await sign(transactionOnlyPayload) }, body: transactionOnlyPayload })).status).toBe(200);
    expect(env.DB.prepare("SELECT status FROM subscriptions WHERE id = 'sub_transaction_only'").first().status).toBe("active");

    const created = subscriptionEvent("subscription.created", {
      id: "sub_trialing",
      custom_data: checkout.custom_data,
      current_billing_period: { ends_at: new Date((now + 20 * 86400) * 1000).toISOString() },
    });
    const createdPayload = JSON.stringify(created);
    expect((await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await sign(createdPayload) }, body: createdPayload })).status).toBe(200);

    now += 1;
    const completed = event({
      id: "txn_trialing",
      subscription_id: "sub_trialing",
      status: "completed",
      custom_data: checkout.custom_data,
      billing_period: { ends_at: new Date((now + 30 * 86400) * 1000).toISOString() },
    });
    const completedPayload = JSON.stringify(completed);
    expect((await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await sign(completedPayload) }, body: completedPayload })).status).toBe(200);

    const row = env.DB.prepare("SELECT status FROM subscriptions WHERE id = 'sub_trialing'").first();
    expect(row.status).toBe("trialing");
  });

  it("uses the event customer for the subscription row and portal after a customer change", async () => {
    const token = await login("customer-change@example.com");
    const account = env.DB.prepare("SELECT id FROM accounts WHERE email = 'customer-change@example.com'").first();
    env.DB.prepare("UPDATE accounts SET paddle_customer_id = 'ctm_old' WHERE id = ?").bind(account.id).run();
    const checkout = await body(await call("/billing/checkout", { method: "POST", body: JSON.stringify({ plan: "monthly" }) }, token));
    expect((await call("/billing/checkout/redeem", { method: "POST", body: JSON.stringify({ ticket: checkout.ticket, source: "test-customer-change" }) })).status).toBe(200);

    const changed = subscriptionEvent("subscription.created", {
      id: "sub_customer_change",
      customer_id: "ctm_new",
      custom_data: checkout.custom_data,
    });
    const changedPayload = JSON.stringify(changed);
    expect((await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await sign(changedPayload) }, body: changedPayload })).status).toBe(200);

    const row = env.DB.prepare("SELECT paddle_customer_id FROM subscriptions WHERE id = 'sub_customer_change'").first();
    expect(row.paddle_customer_id).toBe("ctm_new");
    expect(env.DB.prepare("SELECT paddle_customer_id FROM accounts WHERE id = ?").bind(account.id).first().paddle_customer_id).toBe("ctm_new");
    expect((await call("/billing/portal", {}, token)).status).toBe(200);
    expect(paddle.portals).toEqual(["ctm_new"]);
  });

  it("keeps each subscription row on its own billing period", async () => {
    const token = await login("separate-periods@example.com");
    const account = env.DB.prepare("SELECT id FROM accounts WHERE email = 'separate-periods@example.com'").first();
    const checkout = await body(await call("/billing/checkout", { method: "POST", body: JSON.stringify({ plan: "monthly" }) }, token));
    expect((await call("/billing/checkout/redeem", { method: "POST", body: JSON.stringify({ ticket: checkout.ticket, source: "test-separate-periods" }) })).status).toBe(200);
    const longEnd = new Date((now + 40 * 86400) * 1000).toISOString();
    const shortEnd = new Date((now + 10 * 86400) * 1000).toISOString();

    const long = subscriptionEvent("subscription.created", {
      id: "sub_long_period",
      custom_data: checkout.custom_data,
      current_billing_period: { ends_at: longEnd },
    });
    const longPayload = JSON.stringify(long);
    expect((await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await sign(longPayload) }, body: longPayload })).status).toBe(200);

    now += 1;
    const short = subscriptionEvent("subscription.created", {
      id: "sub_short_period",
      custom_data: checkout.custom_data,
      current_billing_period: { ends_at: shortEnd },
    });
    const shortPayload = JSON.stringify(short);
    expect((await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await sign(shortPayload) }, body: shortPayload })).status).toBe(200);

    const rows = env.DB.prepare("SELECT id, current_period_ends_at FROM subscriptions WHERE id IN ('sub_long_period', 'sub_short_period') ORDER BY id").all().results;
    expect(rows).toEqual([
      { id: "sub_long_period", current_period_ends_at: longEnd },
      { id: "sub_short_period", current_period_ends_at: shortEnd },
    ]);
  });

  it("redeems checkout tickets once; refuses deletion while a subscription bills, deletes once it is canceled (revision 15)", async () => {
    const token = await login("checkout@example.com");
    const checkout = await body(await call("/billing/checkout", { method: "POST", body: JSON.stringify({ plan: "monthly" }) }, token));
    expect((await body(await call("/billing/checkout/redeem", { method: "POST", body: JSON.stringify({ ticket: checkout.ticket }) }))).price_id).toBe("pri_test_monthly");
    expect((await call("/billing/checkout/redeem", { method: "POST", body: JSON.stringify({ ticket: checkout.ticket }) })).status).toBe(410);
    const account = env.DB.prepare("SELECT id FROM accounts WHERE email = 'checkout@example.com'").first();
    env.DB.prepare("INSERT INTO subscriptions (id, account_id, source, paddle_customer_id, price_id, status, current_period_ends_at, occurred_at, updated_at, attribution) VALUES (?, ?, 'paddle', ?, ?, 'active', ?, ?, ?, 'hard')").bind("sub_delete", account.id, "ctm_delete", "pri_test_monthly", new Date((now + 86400) * 1000).toISOString(), now, now).run();
    env.DB.prepare("INSERT INTO usage_daily (account_id, server_day, used) VALUES (?, ?, 1)").bind(account.id, "2026-11-25").run();
    env.DB.prepare("INSERT INTO usage_events (account_id, capture_id, server_day, marker, recorded_at) VALUES (?, ?, ?, ?, ?)").bind(account.id, "delete-capture", "2026-11-25", "marker", now).run();
    env.DB.prepare("INSERT INTO reconcile_events (account_id, capture_id, captured_at, received_at) VALUES (?, ?, ?, ?)").bind(account.id, "delete-offline", "2026-11-25T00:00:00Z", now).run();
    // The redeemed ticket is bound to no subscription yet: the payment may still be on its way.
    const pending = await call("/account", { method: "DELETE" }, token);
    expect(pending.status).toBe(409);
    expect(await body(pending)).toEqual({ error: "checkout_pending", message: "付款正在处理，请稍后再试" });
    env.DB.prepare("UPDATE checkout_tickets SET subscription_id = 'sub_delete' WHERE account_id = ?").bind(account.id).run();
    now += 1;
    paddle.subscriptionsByCustomer.set("ctm_delete", [{ id: "sub_delete", status: "active", scheduledChange: null }]);
    const refused = await call("/account", { method: "DELETE" }, token);
    expect(refused.status).toBe(409);
    expect(await body(refused)).toEqual({
      error: "subscription_active",
      message: "请先在账单页取消订阅，再删除账户",
      portal_url: "https://example.invalid/portal/ctm_delete",
    });
    expect(env.DB.prepare("SELECT COUNT(*) AS count FROM cloud_accounts WHERE account_id = ? AND deleting_at IS NOT NULL").bind(account.id).first().count).toBe(0);
    expect(env.DB.prepare("SELECT COUNT(*) AS count FROM usage_daily WHERE account_id = ?").bind(account.id).first().count).toBe(1);
    // Paddle itself reports the cancel scheduled; the local row is not what lets it through.
    paddle.subscriptionsByCustomer.set("ctm_delete", [{ id: "sub_delete", status: "active", scheduledChange: "cancel" }]);
    expect((await call("/account", { method: "DELETE" }, token)).status).toBe(200);
    expect(env.DB.prepare("SELECT COUNT(*) AS count FROM deleted_paddle_subscriptions").first().count).toBe(0);
    expect(env.DB.prepare("SELECT COUNT(*) AS count FROM sessions WHERE account_id = ?").bind(account.id).first().count).toBe(0);
    expect(env.DB.prepare("SELECT COUNT(*) AS count FROM usage_daily WHERE account_id = ?").bind(account.id).first().count).toBe(0);
    expect(env.DB.prepare("SELECT COUNT(*) AS count FROM usage_events WHERE account_id = ?").bind(account.id).first().count).toBe(0);
    expect(env.DB.prepare("SELECT COUNT(*) AS count FROM reconcile_events WHERE account_id = ?").bind(account.id).first().count).toBe(0);
  });
});

describe("scheduled rate-limit cleanup", () => {
  async function runCron(targetEnv = env) {
    const pending = [];
    await worker.scheduled({ scheduledTime: now * 1000 }, targetEnv, {
      waitUntil(promise) { pending.push(promise); },
    });
    await Promise.all(pending);
  }

  it("deletes only complete windows older than 24 hours using the configured window size", async () => {
    const window = 600;
    now += 123;
    const cutoff = Math.floor((now - 86400) / window);
    const current = Math.floor(now / window);
    const insert = env.DB.prepare("INSERT INTO rate_limits (bucket_key, bucket, count) VALUES (?, ?, ?)");
    env.DB.batch([
      insert.bind("ip:test", cutoff - 1, 3),
      insert.bind("ip:test", cutoff, 4),
      insert.bind("ip:test", cutoff + 1, 5),
      insert.bind("ip:test", current, 6),
    ]);

    await runCron({ ...env, AUTH_REQUEST_WINDOW_SECONDS: String(window) });

    expect(env.DB.prepare("SELECT bucket, count FROM rate_limits ORDER BY bucket").all().results).toEqual([
      { bucket: cutoff, count: 4 },
      { bucket: cutoff + 1, count: 5 },
      { bucket: current, count: 6 },
    ]);
  });

  it("drains a backlog larger than one 1000-row batch in a single daily run", async () => {
    const window = Number(env.AUTH_REQUEST_WINDOW_SECONDS);
    const expired = Math.floor((now - 86400) / window) - 1;
    const current = Math.floor(now / window);
    const insert = env.DB.prepare("INSERT INTO rate_limits (bucket_key, bucket, count) VALUES (?, ?, ?)");
    insert.bind("ip:current", current, 2).run();
    for (let index = 0; index < 2500; index += 1) {
      insert.bind(`ip:expired-${index}`, expired, 1).run();
    }

    await runCron();

    expect(env.DB.prepare("SELECT bucket_key, bucket, count FROM rate_limits").all().results).toEqual([
      { bucket_key: "ip:current", bucket: current, count: 2 },
    ]);
  });
});

describe("grok review regressions", () => {
  it("counts numeric and string offline events beyond the free limit without a retroactive 429", async () => {
    const token = await login("offline-over-limit@example.com");
    for (let index = 0; index < 5; index += 1) {
      expect((await call("/usage/consume", { method: "POST", body: JSON.stringify({ capture_id: `online-${index}` }) }, token)).status).toBe(200);
    }
    const response = await call("/usage/reconcile", {
      method: "POST",
      body: JSON.stringify({ events: [
        { capture_id: "offline-string", at: new Date(now * 1000).toISOString() },
        { capture_id: "offline-number", at: now },
      ] }),
    }, token);
    expect(response.status).toBe(200);
    expect((await body(response)).acknowledged_capture_ids).toEqual(["offline-string", "offline-number"]);
    expect(env.DB.prepare("SELECT used FROM usage_daily").first().used).toBe(7);
    expect((await call("/usage/consume", { method: "POST", body: JSON.stringify({ capture_id: "after-offline" }) }, token)).status).toBe(429);
  });

  it("invalidates rotated codes and rejects concurrent attempts after five", async () => {
    await call("/auth/request-code", { method: "POST", body: JSON.stringify({ email: "rotate@example.com" }) });
    const firstCode = emailSender.messages.at(-1).code;
    await call("/auth/request-code", { method: "POST", body: JSON.stringify({ email: "rotate@example.com" }) });
    const secondCode = emailSender.messages.at(-1).code;
    expect((await call("/auth/verify", { method: "POST", body: JSON.stringify({ email: "rotate@example.com", code: firstCode }) })).status).toBe(400);
    expect((await call("/auth/verify", { method: "POST", body: JSON.stringify({ email: "rotate@example.com", code: secondCode }) })).status).toBe(200);
    await call("/auth/request-code", { method: "POST", body: JSON.stringify({ email: "concurrent@example.com" }) });
    await Promise.all(Array.from({ length: 10 }, () => call("/auth/verify", { method: "POST", body: JSON.stringify({ email: "concurrent@example.com", code: "000000" }) })));
    expect(env.DB.prepare("SELECT attempts FROM auth_codes WHERE email = 'concurrent@example.com'").first().attempts).toBeLessThanOrEqual(5);
  });

  it("protects bound email fallbacks from a different Paddle customer", async () => {
    const token = await login("bound-email@example.com");
    const account = env.DB.prepare("SELECT id FROM accounts WHERE email = 'bound-email@example.com'").first();
    const checkout = await body(await call("/billing/checkout", { method: "POST", body: JSON.stringify({ plan: "monthly" }) }, token));
    await call("/billing/checkout/redeem", { method: "POST", body: JSON.stringify({ ticket: checkout.ticket, source: "node-review" }) });
    const valid = event({ id: "sub_bound", customer_id: "ctm_bound", custom_data: checkout.custom_data });
    const validBody = JSON.stringify(valid);
    expect((await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await sign(validBody) }, body: validBody })).status).toBe(200);
    const hijack = event({ id: "sub_hijack", email: "bound-email@example.com", customer_id: "ctm_attacker", custom_data: null });
    const hijackBody = JSON.stringify(hijack);
    expect((await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await sign(hijackBody) }, body: hijackBody })).status).toBe(503);
  });

  it("deletes an account whose subscription is canceled, removes old auth codes; a later event waits for a person", async () => {
    const token = await login("deleted@example.com");
    const account = env.DB.prepare("SELECT id FROM accounts WHERE email = 'deleted@example.com'").first();
    await call("/auth/request-code", { method: "POST", body: JSON.stringify({ email: "deleted@example.com" }) });
    env.DB.prepare("INSERT INTO subscriptions (id, account_id, source, paddle_customer_id, price_id, status, current_period_ends_at, occurred_at, updated_at, attribution) VALUES (?, ?, 'paddle', ?, ?, 'canceled', ?, ?, ?, 'hard')")
      .bind("sub_deleted", account.id, "ctm_deleted", "pri_test_monthly", new Date((now + 86400) * 1000).toISOString(), now, now).run();
    expect((await call("/account", { method: "DELETE" }, token)).status).toBe(200);
    expect(env.DB.prepare("SELECT COUNT(*) AS count FROM auth_codes WHERE email = 'deleted@example.com'").first().count).toBe(0);
    const old = event({ id: "sub_deleted", subscription_id: "sub_deleted", email: "deleted@example.com", customer_id: "ctm_deleted", custom_data: null });
    const oldBody = JSON.stringify(old);
    expect((await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await sign(oldBody) }, body: oldBody })).status).toBe(200);
    expect(env.DB.prepare("SELECT COUNT(*) AS count FROM accounts WHERE email = 'deleted@example.com'").first().count).toBe(0);
    expect(env.DB.prepare("SELECT reason FROM paddle_unattributed WHERE subscription_id = 'sub_deleted'").first().reason).toBe("no_account");
  });
});

function transactionPayload(accountId, overrides = {}) {
  return {
    transactionId: `tx_${crypto.randomUUID()}`,
    originalTransactionId: "orig_ios_1",
    bundleId: env.APPLE_BUNDLE_ID,
    productId: "io.github.lululynne.livingscrollpdf.ios.member.monthly",
    expiresDate: (now + 30 * 86400) * 1000,
    appAccountToken: accountId,
    environment: "Sandbox",
    signedDate: now * 1000,
    ...overrides,
  };
}

function renewalPayload(originalTransactionId, autoRenewStatus, extra = {}) {
  return { originalTransactionId, autoRenewStatus, environment: "Sandbox", ...extra };
}

function signedNotification(type, transaction, renewal, overrides = {}) {
  const chain = overrides.chain ?? testChain;
  const payload = {
    notificationType: type,
    subtype: overrides.subtype,
    notificationUUID: overrides.notificationUUID ?? crypto.randomUUID(),
    signedDate: overrides.signedDate ?? now * 1000,
    data: {
      bundleId: overrides.bundleId ?? env.APPLE_BUNDLE_ID,
      environment: overrides.environment ?? "Sandbox",
      signedTransactionInfo: signJws(transaction, chain),
      signedRenewalInfo: renewal ? signJws(renewal, chain) : undefined,
    },
  };
  return signJws(payload, chain);
}

async function postNotification(jws) {
  return appleCall("/apple/notifications", { method: "POST", body: JSON.stringify({ signedPayload: jws }) });
}

function postTransaction(token, jws, environment) {
  const init = {
    method: "POST",
    body: JSON.stringify({ signed_transaction: jws }),
  };
  if (environment) init.headers = { "X-Apple-Environment": environment };
  return appleCall("/apple/transactions", init, token);
}

function postAppleRaw(path, body, headers = {}, token) {
  const requestHeaders = new Headers(headers);
  if (token) requestHeaders.set("Authorization", `Bearer ${token}`);
  if (!requestHeaders.has("content-type")) requestHeaders.set("content-type", "application/json");
  const init = { method: "POST", headers: requestHeaders, body };
  if (body instanceof ReadableStream) init.duplex = "half";
  return handleRequest(new Request(`https://api.example.invalid${path}`, init), env, () => now, {
    emailSender, paddleClient: paddle, appleRootDer: testChain.rootDer,
  });
}

async function withBlindIosRenewalInsert(work) {
  const originalPrepare = env.DB.prepare;
  env.DB.prepare = function (sql) {
    const text = String(sql);
    const blind = {
      bind() { return blind; },
      first() { return null; },
      run() { return { success: true, meta: { changes: 0 } }; },
      all() { return { results: [], success: true, meta: { changes: 0 } }; },
    };
    if (/^\s*UPDATE\s+entitlements\b/i.test(text) && text.includes("renewal_event_at") && text.includes("environment")) return blind;
    if (text.includes("SELECT account_id FROM entitlements WHERE account_id = ? AND platform = 'ios' AND environment = ?")) return blind;
    return originalPrepare.call(env.DB, sql);
  };
  try {
    return await work();
  } finally {
    env.DB.prepare = originalPrepare;
  }
}

async function withHiddenIosOwnerLookup(work) {
  const originalPrepare = env.DB.prepare;
  let hidden = false;
  env.DB.prepare = function (sql) {
    if (!hidden && String(sql).includes("platform = 'ios' AND original_transaction_id")) {
      hidden = true;
      const empty = {
        bind() { return empty; },
        first() { return null; },
        run() { return { success: true, meta: { changes: 0 } }; },
        all() { return { results: [], success: true, meta: { changes: 0 } }; },
      };
      return empty;
    }
    return originalPrepare.call(env.DB, sql);
  };
  try {
    return await work();
  } finally {
    env.DB.prepare = originalPrepare;
  }
}

describe("apple purchases and separate platform membership", () => {
  const verifyOptions = () => ({
    rootDer: testChain.rootDer,
    now,
    bundleId: env.APPLE_BUNDLE_ID,
    environments: ["Sandbox", "Production"],
  });

  it("keeps existing desktop columns unchanged when entitlements are introduced", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(migrations[0]);
    db.exec(migrations[1]);
    db.prepare(
      `INSERT INTO accounts (
         id, email, plan, member_until, membership_verified_at, membership_event_at, membership_event_id,
         paddle_customer_id, created_at, updated_at
       ) VALUES (?, ?, 'member', ?, ?, ?, ?, ?, ?, ?)`,
    ).run("acct-member", "member@example.com", "2027-01-01T00:00:00.000Z", 100, 90, "evt-old", "ctm_old", 1, 2);
    db.prepare("INSERT INTO accounts (id, email, plan, created_at, updated_at) VALUES ('acct-free', 'free@example.com', 'free', 3, 4)").run();
    const before = db.prepare("SELECT * FROM accounts ORDER BY id").all();
    db.exec(migrations[2]);
    const after = db.prepare(
      `SELECT id, email, plan, member_until, membership_verified_at, membership_event_at, membership_event_id,
              paddle_customer_id, created_at, updated_at
         FROM accounts ORDER BY id`,
    ).all();
    expect(after).toEqual(before);
    expect(db.prepare("SELECT apple_account_token FROM accounts WHERE id = 'acct-member'").get().apple_account_token).toBeNull();
    expect(db.prepare("SELECT * FROM entitlements WHERE account_id = 'acct-member'").get()).toMatchObject({
      platform: "desktop", source: "paddle", plan: "member", member_until: "2027-01-01T00:00:00.000Z",
      will_renew: null, original_transaction_id: null, event_at: 90, event_id: "evt-old", updated_at: 2,
    });
    expect(db.prepare("SELECT source, plan, member_until, event_at FROM entitlements WHERE account_id = 'acct-free'").get()).toEqual({
      source: null, plan: "free", member_until: null, event_at: null,
    });
    db.exec(migrations[3]);
    const afterRenewalColumns = db.prepare(
      `SELECT id, email, plan, member_until, membership_verified_at, membership_event_at, membership_event_id,
              paddle_customer_id, created_at, updated_at
         FROM accounts ORDER BY id`,
    ).all();
    expect(afterRenewalColumns).toEqual(before);
    expect(db.prepare("PRAGMA table_info(entitlements)").all().map((column) => column.name)).toEqual(
      expect.arrayContaining(["environment", "renewal_event_at", "renewal_event_id"]),
    );
    expect(db.prepare("SELECT environment, renewal_event_at, renewal_event_id FROM entitlements WHERE account_id = 'acct-member'").get()).toEqual({
      environment: null, renewal_event_at: null, renewal_event_id: null,
    });
    db.exec(migrations[4]);
    expect(db.prepare(
      "SELECT source, plan, member_until, will_renew, original_transaction_id, event_at, event_id, environment FROM entitlements WHERE account_id = 'acct-member'",
    ).get()).toEqual({
      source: "paddle", plan: "member", member_until: "2027-01-01T00:00:00.000Z", will_renew: null,
      original_transaction_id: null, event_at: 90, event_id: "evt-old", environment: "",
    });
    expect(db.prepare("SELECT plan, member_until FROM accounts WHERE id = 'acct-member'").get()).toEqual({
      plan: "member", member_until: "2027-01-01T00:00:00.000Z",
    });
    expect(db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'entitlements'").get().sql)
      .toContain("PRIMARY KEY (account_id, platform, environment)");
  });

  it("adds platforms to /me and keeps the desktop projection on the old fields", async () => {
    const token = await login("platforms@example.com");
    const me = await body(await call("/me", { headers: { "X-Apple-Environment": "Sandbox" } }, token));
    expect(me.plan).toBe("free");
    expect(me.member_until).toBeNull();
    expect(me.today_limit).toBe(5);
    expect(me).not.toHaveProperty("apple_account_token");
    expect(me.platforms).toEqual({
      desktop: { plan: "free", member_until: null, source: null, will_renew: null },
      ios: { plan: "free", member_until: null, source: null, will_renew: null },
    });
    const account = env.DB.prepare("SELECT id FROM accounts WHERE email = 'platforms@example.com'").first();
    const checkout = await body(await call("/billing/checkout", { method: "POST", body: JSON.stringify({ plan: "monthly" }) }, token));
    expect((await call("/billing/checkout/redeem", { method: "POST", body: JSON.stringify({ ticket: checkout.ticket, source: "test-platforms" }) })).status).toBe(200);
    const purchased = subscriptionEvent("subscription.activated", {
      status: "active",
      id: "sub_platforms",
      custom_data: checkout.custom_data,
    });
    const raw = JSON.stringify(purchased);
    expect((await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await sign(raw) }, body: raw })).status).toBe(200);
    const member = await body(await call("/me", {}, token));
    expect(member.plan).toBe("member");
    expect(member.today_limit).toBeNull();
    expect(member.platforms.desktop.plan).toBe("member");
    expect(member.platforms.desktop.source).toBe("paddle");
    expect(member.platforms.desktop.will_renew).toBe(true);
    expect(member.platforms.desktop.member_until).toBe(member.member_until);
    expect(member.platforms.ios).toEqual({ plan: "free", member_until: null, source: null, will_renew: null });
    expect(account.id).toBe(member.account_id);
  });

  it("returns a stable apple account token only when the account id is not a UUID", async () => {
    const id = "legacy-account";
    const token = "legacy-session-token";
    const tokenHash = await hashSecret(token, env.SESSION_PEPPER);
    env.DB.prepare("INSERT INTO accounts (id, email, plan, created_at, updated_at) VALUES (?, 'legacy@example.com', 'free', ?, ?)").bind(id, now, now).run();
    env.DB.prepare("INSERT INTO sessions (token_hash, account_id, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?)").bind(tokenHash, id, now, now + 86400, now).run();
    const first = await body(await call("/me", {}, token));
    const second = await body(await call("/me", {}, token));
    expect(first.apple_account_token).toMatch(/^[0-9a-f-]{36}$/i);
    expect(second.apple_account_token).toBe(first.apple_account_token);
    expect(first.account_id).toBe(id);
  });

  it("verifies a generated chain and rejects tampering, the wrong chain, expiry, bundle, and environment", async () => {
    const root = parseCertificate(APPLE_ROOT_CA_G3_DER);
    expect(createHash("sha256").update(APPLE_ROOT_CA_G3_DER).digest("hex")).toBe(APPLE_ROOT_CA_G3_SHA256);
    expect(root.curve).toBe("P-384");
    expect(root.hash).toBe("SHA-384");
    await expect(certificateSignedBy(root, root)).resolves.toBe(true);

    const payload = transactionPayload("11111111-1111-4111-8111-111111111111");
    const signed = signJws(payload, testChain, { includeRoot: true });
    await expect(verifyAppleSignedPayload(signed, verifyOptions())).resolves.toMatchObject({
      payload: { originalTransactionId: "orig_ios_1" },
    });
    await expect(verifyAppleSignedPayload(tamperJws(signed), verifyOptions())).rejects.toMatchObject({ code: "apple_signature_invalid" });
    await expect(verifyAppleSignedPayload(signJws(payload, makeChain({ breakLeaf: true })), verifyOptions())).rejects.toMatchObject({ code: "apple_signature_invalid" });
    await expect(verifyAppleSignedPayload(signJws(payload, makeChain({
      leafNotBefore: new Date("2019-01-01T00:00:00Z"),
      leafNotAfter: new Date("2020-01-01T00:00:00Z"),
    })), verifyOptions())).rejects.toMatchObject({ code: "apple_signature_invalid" });
    await expect(verifyAppleSignedPayload(signJws(payload, makeChain({ omitLeafOid: true })), verifyOptions())).rejects.toMatchObject({ code: "apple_signature_invalid" });
    await expect(verifyAppleSignedPayload(signJws(payload, makeChain({ omitIntermediateOid: true })), verifyOptions())).rejects.toMatchObject({ code: "apple_signature_invalid" });
    await expect(verifyAppleSignedPayload(signJws({ ...payload, bundleId: "io.other.app" }, testChain), verifyOptions())).rejects.toMatchObject({ code: "apple_bundle_mismatch" });
    await expect(verifyAppleSignedPayload(signJws({ ...payload, environment: "Xcode" }, testChain), verifyOptions())).rejects.toMatchObject({ code: "apple_environment_mismatch" });
  });

  it("binds an Apple transaction to the signed-in account and refuses a foreign or unknown token", async () => {
    const token = await login("ios-buyer@example.com");
    const other = await login("ios-other@example.com");
    const account = env.DB.prepare("SELECT id FROM accounts WHERE email = 'ios-buyer@example.com'").first();
    const stranger = env.DB.prepare("SELECT id FROM accounts WHERE email = 'ios-other@example.com'").first();
    const missing = await body(await postTransaction(token, signJws(transactionPayload("99999999-9999-4999-8999-999999999999", {
      originalTransactionId: "orig_missing_token",
    }), testChain)));
    expect(missing.platforms.ios.plan).toBe("free");
    expect(env.DB.prepare("SELECT COUNT(*) AS count FROM entitlements WHERE original_transaction_id = 'orig_missing_token'").first().count).toBe(0);

    const bound = await body(await postTransaction(token, signJws(transactionPayload(account.id, { originalTransactionId: "orig_bound" }), testChain), "Sandbox"));
    expect(bound.plan).toBe("free");
    expect(bound.today_limit).toBe(5);
    expect(bound.platforms.desktop.plan).toBe("free");
    expect(bound.platforms.ios.plan).toBe("member");
    expect(bound.platforms.ios.source).toBe("apple");
    expect(bound.platforms.ios.will_renew).toBe(true);
    expect(env.DB.prepare("SELECT plan, member_until FROM accounts WHERE id = ?").bind(account.id).first()).toMatchObject({ plan: "free", member_until: null });

    const owned = await postTransaction(other, signJws(transactionPayload(stranger.id, {
      originalTransactionId: "orig_bound", transactionId: "tx_owned_again", signedDate: (now + 10) * 1000,
    }), testChain));
    expect(owned.status).toBe(409);
    expect(await body(owned)).toEqual({ error: "apple_transaction_owned" });

    const pointedElsewhere = await postTransaction(token, signJws(transactionPayload(stranger.id, {
      originalTransactionId: "orig_other_token",
    }), testChain));
    expect(pointedElsewhere.status).toBe(409);
    const untrusted = await call("/apple/transactions", {
      method: "POST",
      body: JSON.stringify({ signed_transaction: signJws(transactionPayload(account.id, { originalTransactionId: "orig_untrusted" }), testChain) }),
    }, token);
    expect(untrusted.status).toBe(400);
    expect(await body(untrusted)).toEqual({ error: "apple_signature_invalid" });
  });

  it("applies Apple notifications idempotently, ignores older events, and ends a refund immediately", async () => {
    const token = await login("ios-notify@example.com");
    const account = env.DB.prepare("SELECT id FROM accounts WHERE email = 'ios-notify@example.com'").first();
    const original = "orig_notify";
    const subscribed = transactionPayload(account.id, { originalTransactionId: original, expiresDate: (now + 40 * 86400) * 1000 });
    expect((await postNotification(signedNotification("SUBSCRIBED", subscribed, renewalPayload(original, 1), {
      notificationUUID: "note-subscribed",
    }))).status).toBe(200);
    const duplicate = await postNotification(signedNotification("REFUND", subscribed, renewalPayload(original, 0), {
      notificationUUID: "note-subscribed", signedDate: (now + 50) * 1000,
    }));
    expect(duplicate.status).toBe(200);
    expect(await body(duplicate)).toMatchObject({ duplicate: true });
    let me = await body(await call("/me", { headers: { "X-Apple-Environment": "Sandbox" } }, token));
    expect(me.platforms.ios.plan).toBe("member");
    expect(me.platforms.ios.will_renew).toBe(true);
    expect(me.today_limit).toBe(5);
    expect(me.plan).toBe("free");

    expect((await postNotification(signedNotification("DID_CHANGE_RENEWAL_STATUS", subscribed, renewalPayload(original, 0), {
      notificationUUID: "note-renewal", subtype: "AUTO_RENEW_DISABLED", signedDate: (now + 20) * 1000,
    }))).status).toBe(200);
    me = await body(await call("/me", { headers: { "X-Apple-Environment": "Sandbox" } }, token));
    expect(me.platforms.ios.plan).toBe("member");
    expect(me.platforms.ios.will_renew).toBe(false);
    const until = me.platforms.ios.member_until;

    expect((await postNotification(signedNotification("DID_RENEW", transactionPayload(account.id, {
      originalTransactionId: original, expiresDate: (now + 70 * 86400) * 1000, signedDate: (now + 30) * 1000,
    }), renewalPayload(original, 1), {
      notificationUUID: "note-renew", signedDate: (now + 30) * 1000,
    }))).status).toBe(200);
    me = await body(await call("/me", { headers: { "X-Apple-Environment": "Sandbox" } }, token));
    expect(Date.parse(me.platforms.ios.member_until)).toBeGreaterThan(Date.parse(until));

    expect((await postNotification(signedNotification("REFUND", transactionPayload(account.id, {
      originalTransactionId: original, expiresDate: (now + 90 * 86400) * 1000,
    }), renewalPayload(original, 1), {
      notificationUUID: "note-old-refund", signedDate: (now + 10) * 1000,
    }))).status).toBe(200);
    me = await body(await call("/me", { headers: { "X-Apple-Environment": "Sandbox" } }, token));
    expect(me.platforms.ios.plan).toBe("member");

    expect((await postNotification(signedNotification("REFUND", transactionPayload(account.id, {
      originalTransactionId: original, expiresDate: (now + 90 * 86400) * 1000,
    }), renewalPayload(original, 1), {
      notificationUUID: "note-refund", signedDate: (now + 40) * 1000,
    }))).status).toBe(200);
    me = await body(await call("/me", { headers: { "X-Apple-Environment": "Sandbox" } }, token));
    expect(me.platforms.ios.plan).toBe("free");
    expect(me.platforms.ios.will_renew).toBe(false);
    expect(Date.parse(me.platforms.ios.member_until) / 1000).toBeLessThanOrEqual(now);
    expect(me.today_limit).toBe(5);
    expect(env.DB.prepare("SELECT plan FROM accounts WHERE id = ?").bind(account.id).first().plan).toBe("free");

    const consumed = await call("/usage/consume", { method: "POST", body: JSON.stringify({ capture_id: "ios-does-not-unlock" }) }, token);
    expect(consumed.status).toBe(200);
    expect((await body(consumed)).charged).toBe(true);
  });

  it("ends expired Apple membership, keeps billing retry inside grace, and does not revive a deleted account", async () => {
    const token = await login("ios-end@example.com");
    const account = env.DB.prepare("SELECT id FROM accounts WHERE email = 'ios-end@example.com'").first();
    const original = "orig_end";
    const active = transactionPayload(account.id, { originalTransactionId: original });
    expect((await postNotification(signedNotification("SUBSCRIBED", active, renewalPayload(original, 1)))).status).toBe(200);
    expect((await postNotification(signedNotification("EXPIRED", transactionPayload(account.id, {
      originalTransactionId: original, expiresDate: (now + 10 * 86400) * 1000,
    }), renewalPayload(original, 0), { signedDate: (now + 5) * 1000 }))).status).toBe(200);
    let me = await body(await call("/me", { headers: { "X-Apple-Environment": "Sandbox" } }, token));
    expect(me.platforms.ios.plan).toBe("free");

    expect((await postNotification(signedNotification("DID_RENEW", transactionPayload(account.id, {
      originalTransactionId: original, expiresDate: (now + 20 * 86400) * 1000,
    }), renewalPayload(original, 1), { signedDate: (now + 6) * 1000 }))).status).toBe(200);
    expect((await postNotification(signedNotification("DID_FAIL_TO_RENEW", transactionPayload(account.id, {
      originalTransactionId: original, expiresDate: (now - 60) * 1000,
    }), renewalPayload(original, 1, { gracePeriodExpiresDate: (now + 5 * 86400) * 1000 }), {
      signedDate: (now + 7) * 1000,
    }))).status).toBe(200);
    me = await body(await call("/me", { headers: { "X-Apple-Environment": "Sandbox" } }, token));
    expect(me.platforms.ios.plan).toBe("member");
    expect(me.plan).toBe("free");
    expect(me.today_limit).toBe(5);

    expect((await postNotification(signedNotification("REVOKE", active, renewalPayload(original, 0), {
      signedDate: (now + 8) * 1000,
    }))).status).toBe(200);
    const removed = await call("/account", { method: "DELETE" }, token);
    expect(removed.status).toBe(200);
    expect(await body(removed)).toEqual({ ok: true, apple_subscription_active: false });

    const live = await login("ios-live-delete@example.com");
    const liveAccount = env.DB.prepare("SELECT id FROM accounts WHERE email = 'ios-live-delete@example.com'").first();
    expect((await postTransaction(live, signJws(transactionPayload(liveAccount.id, { originalTransactionId: "orig_live" }), testChain))).status).toBe(200);
    const deleting = await call("/account", { method: "DELETE" }, live);
    expect(await body(deleting)).toEqual({ ok: true, apple_subscription_active: true });
    const again = await login("ios-live-delete@example.com");
    const revived = env.DB.prepare("SELECT id FROM accounts WHERE email = 'ios-live-delete@example.com'").first();
    expect(revived.id).not.toBe(liveAccount.id);
    expect((await postNotification(signedNotification("DID_RENEW", transactionPayload(revived.id, {
      originalTransactionId: "orig_live", expiresDate: (now + 30 * 86400) * 1000,
    }), renewalPayload("orig_live", 1), { signedDate: (now + 20) * 1000 }))).status).toBe(200);
    const after = await body(await call("/me", {}, again));
    expect(after.platforms.ios.plan).toBe("free");
    expect(env.DB.prepare("SELECT COUNT(*) AS count FROM entitlements WHERE original_transaction_id = 'orig_live'").first().count).toBe(0);
  });

  it("revokes an Apple transaction when revocationDate is present", async () => {
    const token = await login("ios-revoke@example.com");
    const account = env.DB.prepare("SELECT id FROM accounts WHERE email = 'ios-revoke@example.com'").first();
    const original = "orig_revoke";
    const granted = await body(await postTransaction(token, signJws(transactionPayload(account.id, {
      originalTransactionId: original,
    }), testChain), "Sandbox"));
    expect(granted.platforms.ios.plan).toBe("member");
    const revoked = await postTransaction(token, signJws(transactionPayload(account.id, {
      originalTransactionId: original,
      revocationDate: now * 1000,
      signedDate: (now + 15) * 1000,
      transactionId: "tx_revoke",
    }), testChain), "Sandbox");
    expect(revoked.status).toBe(200);
    const me = await body(revoked);
    expect(me.platforms.ios.plan).toBe("free");
    expect(me.platforms.ios.will_renew).toBe(false);
    expect(me.plan).toBe("free");
    expect(me.today_limit).toBe(5);
    expect(Date.parse(me.platforms.ios.member_until) / 1000).toBeLessThanOrEqual(now);
  });

  it("rejects a JWS whose alg is not ES256", async () => {
    const payload = transactionPayload("11111111-1111-4111-8111-111111111111");
    await expect(verifyAppleSignedPayload(signJws(payload, testChain, { alg: "HS256" }), verifyOptions()))
      .rejects.toMatchObject({ code: "apple_signature_invalid" });
    const token = await login("ios-alg@example.com");
    const account = env.DB.prepare("SELECT id FROM accounts WHERE email = 'ios-alg@example.com'").first();
    const rejected = await postTransaction(token, signJws(transactionPayload(account.id, {
      originalTransactionId: "orig_alg",
    }), testChain, { alg: "RS256" }));
    expect(rejected.status).toBe(400);
    expect(await body(rejected)).toEqual({ error: "apple_signature_invalid" });
    expect(env.DB.prepare("SELECT COUNT(*) AS count FROM entitlements WHERE original_transaction_id = 'orig_alg'").first().count).toBe(0);
  });

  it("rejects a notification whose inner JWS fails without recording its UUID", async () => {
    const token = await login("ios-inner@example.com");
    const account = env.DB.prepare("SELECT id FROM accounts WHERE email = 'ios-inner@example.com'").first();
    const original = "orig_inner";
    const badInner = signJws(transactionPayload(account.id, { originalTransactionId: original }), makeChain({ breakLeaf: true }));
    const failed = await postNotification(signJws({
      notificationType: "SUBSCRIBED",
      notificationUUID: "note-inner-fail",
      signedDate: now * 1000,
      data: {
        bundleId: env.APPLE_BUNDLE_ID,
        environment: "Sandbox",
        signedTransactionInfo: badInner,
      },
    }, testChain));
    expect(failed.status).toBe(400);
    expect(await body(failed)).toEqual({ error: "apple_signature_invalid" });
    expect(env.DB.prepare("SELECT COUNT(*) AS count FROM apple_notifications WHERE notification_uuid = 'note-inner-fail'").first().count).toBe(0);

    const accepted = await postNotification(signedNotification("SUBSCRIBED", transactionPayload(account.id, {
      originalTransactionId: original,
    }), renewalPayload(original, 1), { notificationUUID: "note-inner-fail" }));
    expect(accepted.status).toBe(200);
    const me = await body(await call("/me", { headers: { "X-Apple-Environment": "Sandbox" } }, token));
    expect(me.platforms.ios.plan).toBe("member");
    expect(env.DB.prepare("SELECT notification_uuid FROM apple_notifications WHERE notification_uuid = 'note-inner-fail'").first().notification_uuid).toBe("note-inner-fail");
  });

  it("returns 409 when a transaction insert loses the ios original unique race", async () => {
    const tokenA = await login("ios-race-a@example.com");
    const tokenB = await login("ios-race-b@example.com");
    const a = env.DB.prepare("SELECT id FROM accounts WHERE email = 'ios-race-a@example.com'").first();
    const b = env.DB.prepare("SELECT id FROM accounts WHERE email = 'ios-race-b@example.com'").first();
    expect((await postTransaction(tokenA, signJws(transactionPayload(a.id, { originalTransactionId: "orig_race" }), testChain))).status).toBe(200);
    const raced = await withHiddenIosOwnerLookup(() => postTransaction(tokenB, signJws(transactionPayload(b.id, {
      originalTransactionId: "orig_race",
      transactionId: "tx_race",
      signedDate: (now + 5) * 1000,
    }), testChain)));
    expect(raced.status).toBe(409);
    expect(await body(raced)).toEqual({ error: "apple_transaction_owned" });
    expect(env.DB.prepare("SELECT account_id FROM entitlements WHERE original_transaction_id = 'orig_race'").first().account_id).toBe(a.id);
    expect(env.DB.prepare("SELECT account_id FROM entitlements WHERE account_id = ? AND platform = 'ios'").bind(b.id).first()).toBeNull();
  });

  it("logs and returns 200 when a notification insert loses the ios original unique race", async () => {
    const tokenB = await login("ios-note-race-b@example.com");
    const tokenA = await login("ios-note-race-a@example.com");
    const a = env.DB.prepare("SELECT id FROM accounts WHERE email = 'ios-note-race-a@example.com'").first();
    const b = env.DB.prepare("SELECT id FROM accounts WHERE email = 'ios-note-race-b@example.com'").first();
    expect((await postTransaction(tokenA, signJws(transactionPayload(a.id, { originalTransactionId: "orig_note_race" }), testChain))).status).toBe(200);
    const raced = await withHiddenIosOwnerLookup(() => postNotification(signedNotification("SUBSCRIBED", transactionPayload(b.id, {
      originalTransactionId: "orig_note_race",
      signedDate: (now + 8) * 1000,
    }), renewalPayload("orig_note_race", 1), {
      notificationUUID: "note-unique-race",
      signedDate: (now + 8) * 1000,
    })));
    expect(raced.status).toBe(200);
    expect(await body(raced)).toEqual({ ok: true });
    expect(env.DB.prepare("SELECT kind FROM webhook_logs WHERE event_id = 'note-unique-race'").first().kind).toBe("apple_transaction_owned");
    expect(env.DB.prepare("SELECT account_id FROM entitlements WHERE original_transaction_id = 'orig_note_race'").first().account_id).toBe(a.id);
    expect((await body(await call("/me", {}, tokenB))).platforms.ios.plan).toBe("free");
    expect(env.DB.prepare("SELECT notification_uuid FROM apple_notifications WHERE notification_uuid = 'note-unique-race'").first().notification_uuid).toBe("note-unique-race");
  });

  it("accepts only the monthly and yearly iOS product ids", async () => {
    const token = await login("ios-product@example.com");
    const account = env.DB.prepare("SELECT id FROM accounts WHERE email = 'ios-product@example.com'").first();
    const unknown = await postTransaction(token, signJws(transactionPayload(account.id, {
      productId: "io.github.lululynne.livingscrollpdf.ios.tip",
      originalTransactionId: "orig_unknown_product",
    }), testChain));
    expect(unknown.status).toBe(400);
    expect(await body(unknown)).toEqual({ error: "apple_product_unknown" });
    expect(env.DB.prepare("SELECT COUNT(*) AS count FROM entitlements WHERE original_transaction_id = 'orig_unknown_product'").first().count).toBe(0);

    const yearly = await body(await postTransaction(token, signJws(transactionPayload(account.id, {
      productId: "io.github.lululynne.livingscrollpdf.ios.member.yearly",
      originalTransactionId: "orig_yearly",
    }), testChain), "Sandbox"));
    expect(yearly.platforms.ios.plan).toBe("member");
    expect(yearly.platforms.desktop.plan).toBe("free");

    const note = await postNotification(signedNotification("SUBSCRIBED", transactionPayload(account.id, {
      productId: "io.github.lululynne.livingscrollpdf.ios.extra",
      originalTransactionId: "orig_unknown_note",
    }), renewalPayload("orig_unknown_note", 1), { notificationUUID: "note-unknown-product" }));
    expect(note.status).toBe(200);
    expect(await body(note)).toEqual({ ok: true });
    expect(env.DB.prepare("SELECT COUNT(*) AS count FROM entitlements WHERE original_transaction_id = 'orig_unknown_note'").first().count).toBe(0);
    expect(env.DB.prepare("SELECT kind FROM webhook_logs WHERE event_id = 'note-unknown-product'").first().kind).toBe("apple_product_unknown");
    const iosOriginal = env.DB.prepare("SELECT original_transaction_id, plan FROM entitlements WHERE account_id = ? AND platform = 'ios'").bind(account.id).first();
    expect(iosOriginal).toEqual({ original_transaction_id: "orig_yearly", plan: "member" });
  });

  it("rejects apple request bodies larger than 1 MB", async () => {
    const token = await login("ios-body@example.com");
    const over = String(1024 * 1024 + 1);
    const declaredTransaction = await postAppleRaw("/apple/transactions", JSON.stringify({ signed_transaction: "x" }), {
      "content-length": over,
    }, token);
    expect(declaredTransaction.status).toBe(413);
    expect(await body(declaredTransaction)).toEqual({ error: "payload_too_large" });
    const declaredNotification = await postAppleRaw("/apple/notifications", JSON.stringify({ signedPayload: "x" }), {
      "content-length": over,
    });
    expect(declaredNotification.status).toBe(413);
    expect(await body(declaredNotification)).toEqual({ error: "payload_too_large" });

    const oversized = "x".repeat(1024 * 1024 + 1);
    const actualTransaction = await postAppleRaw("/apple/transactions", oversized, { "content-length": "10" }, token);
    expect(actualTransaction.status).toBe(413);
    const actualNotification = await postAppleRaw("/apple/notifications", oversized, { "content-length": "10" });
    expect(actualNotification.status).toBe(413);
    expect(env.DB.prepare("SELECT COUNT(*) AS count FROM apple_notifications").first().count).toBe(0);
    expect(env.DB.prepare("SELECT COUNT(*) AS count FROM entitlements WHERE platform = 'ios' AND account_id = (SELECT id FROM accounts WHERE email = 'ios-body@example.com')").first().count).toBe(0);
  });

  it("does not grant when the original is unbound and the JWS has no appAccountToken", async () => {
    const token = await login("ios-no-token@example.com");
    const account = env.DB.prepare("SELECT id FROM accounts WHERE email = 'ios-no-token@example.com'").first();
    const payload = transactionPayload(account.id, { originalTransactionId: "orig_no_token", transactionId: "tx_no_token" });
    delete payload.appAccountToken;
    const response = await postTransaction(token, signJws(payload, testChain));
    expect(response.status).toBe(200);
    expect((await body(response)).platforms.ios.plan).toBe("free");
    expect(env.DB.prepare("SELECT COUNT(*) AS count FROM entitlements WHERE original_transaction_id = 'orig_no_token'").first().count).toBe(0);
    expect(env.DB.prepare("SELECT kind FROM webhook_logs WHERE event_id = 'tx_no_token' AND kind = 'apple_account_token_missing'").first().kind)
      .toBe("apple_account_token_missing");
  });

  it("refreshes a bound original when the token is missing or unknown, and still rejects another account's token", async () => {
    const token = await login("ios-refresh@example.com");
    const other = await login("ios-refresh-other@example.com");
    const account = env.DB.prepare("SELECT id FROM accounts WHERE email = 'ios-refresh@example.com'").first();
    const stranger = env.DB.prepare("SELECT id FROM accounts WHERE email = 'ios-refresh-other@example.com'").first();
    const original = "orig_refresh";
    const first = await body(await postTransaction(token, signJws(transactionPayload(account.id, {
      originalTransactionId: original,
      expiresDate: (now + 10 * 86400) * 1000,
      signedDate: now * 1000,
      transactionId: "tx_refresh_1",
    }), testChain), "Sandbox"));
    expect(first.platforms.ios.plan).toBe("member");
    expect(first.platforms.ios).not.toHaveProperty("environment");
    const until = Date.parse(first.platforms.ios.member_until);
    expect(env.DB.prepare("SELECT environment FROM entitlements WHERE original_transaction_id = ?").bind(original).first().environment).toBe("Sandbox");
    expect(env.DB.prepare("SELECT kind FROM webhook_logs WHERE event_id = 'tx_refresh_1' AND kind = 'apple_sandbox_transaction'").first().kind)
      .toBe("apple_sandbox_transaction");

    const missing = transactionPayload(account.id, {
      originalTransactionId: original,
      expiresDate: (now + 40 * 86400) * 1000,
      signedDate: (now + 20) * 1000,
      transactionId: "tx_refresh_missing",
    });
    delete missing.appAccountToken;
    const refreshed = await body(await postTransaction(token, signJws(missing, testChain), "Sandbox"));
    expect(Date.parse(refreshed.platforms.ios.member_until)).toBeGreaterThan(until);

    const unknown = await body(await postTransaction(token, signJws(transactionPayload("99999999-9999-4999-8999-999999999999", {
      originalTransactionId: original,
      expiresDate: (now + 80 * 86400) * 1000,
      signedDate: (now + 30) * 1000,
      transactionId: "tx_refresh_unknown",
    }), testChain), "Sandbox"));
    expect(Date.parse(unknown.platforms.ios.member_until)).toBeGreaterThan(Date.parse(refreshed.platforms.ios.member_until));

    const foreignToken = await postTransaction(token, signJws(transactionPayload(stranger.id, {
      originalTransactionId: original,
      signedDate: (now + 40) * 1000,
      transactionId: "tx_refresh_foreign_token",
    }), testChain));
    expect(foreignToken.status).toBe(409);
    expect(await body(foreignToken)).toEqual({ error: "apple_transaction_owned" });
    expect(other).toBeTruthy();
  });

  it("stores Production without a sandbox mark and keeps environment off /me", async () => {
    const token = await login("ios-prod@example.com");
    const account = env.DB.prepare("SELECT id FROM accounts WHERE email = 'ios-prod@example.com'").first();
    const me = await body(await postTransaction(token, signJws(transactionPayload(account.id, {
      originalTransactionId: "orig_prod",
      environment: "Production",
      transactionId: "tx_prod",
    }), testChain)));
    expect(me.platforms.ios.plan).toBe("member");
    expect(me.platforms.ios).not.toHaveProperty("environment");
    expect(me.platforms.desktop).not.toHaveProperty("environment");
    expect(env.DB.prepare("SELECT environment FROM entitlements WHERE original_transaction_id = 'orig_prod'").first().environment).toBe("Production");
    expect(env.DB.prepare("SELECT COUNT(*) AS count FROM webhook_logs WHERE event_id = 'tx_prod' AND kind = 'apple_sandbox_transaction'").first().count).toBe(0);
  });

  it("logs and skips a notification that has no token and an unbound original", async () => {
    const payload = transactionPayload("11111111-1111-4111-8111-111111111111", { originalTransactionId: "orig_note_no_token" });
    delete payload.appAccountToken;
    const response = await postNotification(signedNotification("SUBSCRIBED", payload, renewalPayload("orig_note_no_token", 1), {
      notificationUUID: "note-no-token",
    }));
    expect(response.status).toBe(200);
    expect(await body(response)).toEqual({ ok: true });
    expect(env.DB.prepare("SELECT kind FROM webhook_logs WHERE event_id = 'note-no-token' AND kind = 'apple_account_token_missing'").first().kind)
      .toBe("apple_account_token_missing");
    expect(env.DB.prepare("SELECT COUNT(*) AS count FROM entitlements WHERE original_transaction_id = 'orig_note_no_token'").first().count).toBe(0);
  });

  it("lets an earlier SUBSCRIBED become member after DID_CHANGE_RENEWAL_STATUS arrived first", async () => {
    const token = await login("ios-renewal-first@example.com");
    const account = env.DB.prepare("SELECT id FROM accounts WHERE email = 'ios-renewal-first@example.com'").first();
    const original = "orig_renewal_first";
    const transaction = transactionPayload(account.id, {
      originalTransactionId: original,
      expiresDate: (now + 30 * 86400) * 1000,
      signedDate: now * 1000,
    });
    const renewalFirst = await postNotification(signedNotification("DID_CHANGE_RENEWAL_STATUS", transaction, renewalPayload(original, 0), {
      notificationUUID: "note-renewal-first",
      subtype: "AUTO_RENEW_DISABLED",
      signedDate: (now + 50) * 1000,
    }));
    expect(renewalFirst.status).toBe(200);
    expect(env.DB.prepare(
      "SELECT plan, event_at, event_id, will_renew, renewal_event_at, renewal_event_id, environment FROM entitlements WHERE original_transaction_id = ?",
    ).bind(original).first()).toEqual({
      plan: "free",
      event_at: null,
      event_id: null,
      will_renew: 0,
      renewal_event_at: (now + 50) * 1000,
      renewal_event_id: "note-renewal-first",
      environment: "Sandbox",
    });
    expect(env.DB.prepare("SELECT kind FROM webhook_logs WHERE event_id = 'note-renewal-first' AND kind = 'apple_renewal_status_pending'").first().kind)
      .toBe("apple_renewal_status_pending");

    const subscribed = await postNotification(signedNotification("SUBSCRIBED", transaction, renewalPayload(original, 1), {
      notificationUUID: "note-subscribed-after-renewal",
      signedDate: now * 1000,
    }));
    expect(subscribed.status).toBe(200);
    const row = env.DB.prepare(
      "SELECT plan, member_until, event_at, event_id, will_renew, renewal_event_at, renewal_event_id, environment FROM entitlements WHERE original_transaction_id = ?",
    ).bind(original).first();
    expect(row).toMatchObject({
      plan: "member",
      member_until: new Date((now + 30 * 86400) * 1000).toISOString(),
      event_at: now * 1000,
      event_id: "note-subscribed-after-renewal",
      will_renew: 0,
      renewal_event_at: (now + 50) * 1000,
      renewal_event_id: "note-renewal-first",
      environment: "Sandbox",
    });
    const me = await body(await call("/me", { headers: { "X-Apple-Environment": "Sandbox" } }, token));
    expect(me.platforms.ios.plan).toBe("member");
    expect(me.platforms.ios.will_renew).toBe(false);
    expect(me.platforms.ios.member_until).toBe(new Date((now + 30 * 86400) * 1000).toISOString());
    expect(me.platforms.ios).not.toHaveProperty("environment");
    expect(env.DB.prepare("SELECT kind FROM webhook_logs WHERE event_id = 'note-subscribed-after-renewal' AND kind = 'apple_sandbox_transaction'").first().kind)
      .toBe("apple_sandbox_transaction");
  });

  it("rejects an overlong JWS, a fourth certificate, and a certificate larger than 8 KB", async () => {
    const payload = transactionPayload("11111111-1111-4111-8111-111111111111", { originalTransactionId: "orig_limits" });
    await expect(verifyAppleSignedPayload("a".repeat(APPLE_JWS_MAX_CHARS + 1), verifyOptions()))
      .rejects.toMatchObject({ code: "apple_signature_invalid" });
    const four = [
      testChain.leafCert.toString("base64"),
      testChain.intermediateCert.toString("base64"),
      testChain.rootCert.toString("base64"),
      testChain.rootCert.toString("base64"),
    ];
    await expect(verifyAppleSignedPayload(signJws(payload, testChain, { x5c: four }), verifyOptions()))
      .rejects.toMatchObject({ code: "apple_signature_invalid" });
    const fat = Buffer.alloc(APPLE_CERT_MAX_DER_BYTES + 1, 1).toString("base64");
    await expect(verifyAppleSignedPayload(signJws(payload, testChain, {
      x5c: [testChain.leafCert.toString("base64"), fat],
    }), verifyOptions())).rejects.toMatchObject({ code: "apple_signature_invalid" });
    const rooted = signJws(payload, testChain, { includeRoot: true });
    await expect(verifyAppleSignedPayload(rooted, verifyOptions())).resolves.toMatchObject({
      payload: { originalTransactionId: "orig_limits" },
    });
    expect(rooted.length).toBeLessThanOrEqual(APPLE_JWS_MAX_CHARS);
  });

  it("treats an out-of-range expiresDate as missing and does not return 500", async () => {
    const token = await login("ios-date@example.com");
    const account = env.DB.prepare("SELECT id FROM accounts WHERE email = 'ios-date@example.com'").first();
    const extremes = [8_640_000_000_000_001, 0, -1, "99999999999999999999", 8.5];
    for (const [index, expiresDate] of extremes.entries()) {
      const response = await postTransaction(token, signJws(transactionPayload(account.id, {
        originalTransactionId: `orig_date_${index}`,
        transactionId: `tx_date_${index}`,
        expiresDate,
      }), testChain));
      expect(response.status).toBe(200);
      expect((await body(response)).platforms.ios.plan).toBe("free");
    }
    expect(env.DB.prepare("SELECT COUNT(*) AS count FROM entitlements WHERE account_id = ? AND platform = 'ios'").bind(account.id).first().count).toBe(0);
    expect(env.DB.prepare("SELECT COUNT(*) AS count FROM webhook_logs WHERE kind = 'apple_missing_expires' AND event_id LIKE 'tx_date_%'").first().count).toBe(extremes.length);

    const edge = await body(await postTransaction(token, signJws(transactionPayload(account.id, {
      originalTransactionId: "orig_date_edge",
      transactionId: "tx_date_edge",
      expiresDate: 8_640_000_000_000_000,
    }), testChain), "Sandbox"));
    expect(edge.platforms.ios.plan).toBe("member");
    expect(edge.platforms.ios.member_until).toBe(new Date(8_640_000_000_000_000).toISOString());

    const note = await postNotification(signedNotification("SUBSCRIBED", transactionPayload(account.id, {
      originalTransactionId: "orig_date_note",
      expiresDate: 8_640_000_000_000_001,
    }), renewalPayload("orig_date_note", 1), { notificationUUID: "note-extreme-expires" }));
    expect(note.status).toBe(200);
    expect(await body(note)).toEqual({ ok: true });
    expect(env.DB.prepare("SELECT kind FROM webhook_logs WHERE event_id = 'note-extreme-expires' AND kind = 'apple_missing_expires'").first().kind)
      .toBe("apple_missing_expires");
    expect(env.DB.prepare("SELECT COUNT(*) AS count FROM entitlements WHERE original_transaction_id = 'orig_date_note'").first().count).toBe(0);
  });

  it("keeps populated 0003 and 0004 rows when the environment primary key is added", () => {
    const db = new DatabaseSync(":memory:");
    for (const migration of migrations.slice(0, 4)) db.exec(migration);
    db.prepare("INSERT INTO accounts (id, email, plan, member_until, created_at, updated_at) VALUES ('acct-desk', 'desk@example.com', 'member', '2027-06-01T00:00:00.000Z', 1, 2)").run();
    db.prepare("INSERT INTO accounts (id, email, plan, created_at, updated_at) VALUES ('acct-sand', 'sand@example.com', 'free', 3, 4)").run();
    db.prepare("INSERT INTO accounts (id, email, plan, created_at, updated_at) VALUES ('acct-null', 'null@example.com', 'free', 5, 6)").run();
    db.prepare("INSERT INTO accounts (id, email, plan, created_at, updated_at) VALUES ('acct-xcode', 'xcode@example.com', 'free', 7, 8)").run();
    db.prepare(
      `INSERT INTO entitlements (
         account_id, platform, source, plan, member_until, will_renew, original_transaction_id,
         event_at, event_id, environment, renewal_event_at, renewal_event_id, updated_at
       ) VALUES ('acct-desk', 'desktop', 'paddle', 'member', '2027-06-01T00:00:00.000Z', 1, NULL, 90, 'evt-desk', NULL, NULL, NULL, 2)`,
    ).run();
    db.prepare(
      `INSERT INTO entitlements (
         account_id, platform, source, plan, member_until, will_renew, original_transaction_id,
         event_at, event_id, environment, renewal_event_at, renewal_event_id, updated_at
       ) VALUES ('acct-sand', 'ios', 'apple', 'member', '2027-02-01T00:00:00.000Z', 0, 'orig_old_sand', 111, 'evt-sand', 'Sandbox', 222, 'ren-sand', 4)`,
    ).run();
    db.prepare(
      `INSERT INTO entitlements (
         account_id, platform, source, plan, member_until, will_renew, original_transaction_id,
         event_at, event_id, environment, renewal_event_at, renewal_event_id, updated_at
       ) VALUES ('acct-null', 'ios', 'apple', 'member', '2027-03-01T00:00:00.000Z', 1, 'orig_old_null', 333, 'evt-null', NULL, 444, 'ren-null', 6)`,
    ).run();
    db.prepare(
      `INSERT INTO entitlements (
         account_id, platform, source, plan, member_until, will_renew, original_transaction_id,
         event_at, event_id, environment, renewal_event_at, renewal_event_id, updated_at
       ) VALUES ('acct-xcode', 'ios', 'apple', 'free', '2027-05-01T00:00:00.000Z', 1, 'orig_old_xcode', 777, 'evt-xcode', 'Xcode', 888, 'ren-xcode', 8)`,
    ).run();
    const accountsBefore = db.prepare("SELECT id, plan, member_until FROM accounts ORDER BY id").all();
    db.exec(migrations[4]);
    expect(db.prepare("SELECT id, plan, member_until FROM accounts ORDER BY id").all()).toEqual(accountsBefore);
    expect(db.prepare("SELECT environment, plan, member_until, source, will_renew, event_at, event_id FROM entitlements WHERE account_id = 'acct-desk'").get()).toEqual({
      environment: "", plan: "member", member_until: "2027-06-01T00:00:00.000Z", source: "paddle",
      will_renew: 1, event_at: 90, event_id: "evt-desk",
    });
    expect(db.prepare("SELECT environment, plan, member_until, will_renew, original_transaction_id, event_at, event_id, renewal_event_at, renewal_event_id FROM entitlements WHERE account_id = 'acct-sand'").get()).toEqual({
      environment: "Sandbox", plan: "member", member_until: "2027-02-01T00:00:00.000Z", will_renew: 0,
      original_transaction_id: "orig_old_sand", event_at: 111, event_id: "evt-sand",
      renewal_event_at: 222, renewal_event_id: "ren-sand",
    });
    expect(db.prepare("SELECT environment, plan, member_until, will_renew, original_transaction_id, event_at, renewal_event_at FROM entitlements WHERE account_id = 'acct-null'").get()).toEqual({
      environment: "Production", plan: "member", member_until: "2027-03-01T00:00:00.000Z", will_renew: 1,
      original_transaction_id: "orig_old_null", event_at: 333, renewal_event_at: 444,
    });
    expect(db.prepare("SELECT environment, plan, member_until, original_transaction_id, renewal_event_id FROM entitlements WHERE account_id = 'acct-xcode'").get()).toEqual({
      environment: "Sandbox", plan: "free", member_until: "2027-05-01T00:00:00.000Z",
      original_transaction_id: "orig_old_xcode", renewal_event_id: "ren-xcode",
    });
    db.prepare(
      `INSERT INTO entitlements (
         account_id, platform, environment, source, plan, updated_at, original_transaction_id
       ) VALUES ('acct-sand', 'ios', 'Production', 'apple', 'member', 9, 'orig_old_prod')`,
    ).run();
    expect(db.prepare("SELECT COUNT(*) AS count FROM entitlements WHERE account_id = 'acct-sand' AND platform = 'ios'").get().count).toBe(2);
  });

  it("projects /me from X-Apple-Environment and stores the JWS environment", async () => {
    const token = await login("ios-view@example.com");
    const account = env.DB.prepare("SELECT id FROM accounts WHERE email = 'ios-view@example.com'").first();
    const sand = await body(await postTransaction(token, signJws(transactionPayload(account.id, {
      originalTransactionId: "orig_view_sand",
      environment: "Sandbox",
      transactionId: "tx_view_sand",
      expiresDate: (now + 15 * 86400) * 1000,
    }), testChain), "Production"));
    expect(sand.platforms.ios.plan).toBe("free");
    expect(env.DB.prepare("SELECT environment FROM entitlements WHERE original_transaction_id = 'orig_view_sand'").first().environment).toBe("Sandbox");
    expect((await body(await call("/me", {}, token))).platforms.ios.plan).toBe("free");
    const sandboxView = await body(await call("/me", { headers: { "X-Apple-Environment": "Sandbox" } }, token));
    expect(sandboxView.platforms.ios.plan).toBe("member");
    expect(sandboxView.platforms.ios.member_until).toBe(new Date((now + 15 * 86400) * 1000).toISOString());
    expect((await body(await call("/me", { headers: { "X-Apple-Environment": "Xcode" } }, token))).platforms.ios.plan).toBe("member");
    expect((await body(await call("/me", { headers: { "X-Apple-Environment": "sandbox" } }, token))).platforms.ios.plan).toBe("free");

    const answeredAsSandbox = await body(await postTransaction(token, signJws(transactionPayload(account.id, {
      originalTransactionId: "orig_view_prod",
      environment: "Production",
      transactionId: "tx_view_prod",
      expiresDate: (now + 40 * 86400) * 1000,
    }), testChain), "Sandbox"));
    expect(answeredAsSandbox.platforms.ios.member_until).toBe(new Date((now + 15 * 86400) * 1000).toISOString());
    expect(env.DB.prepare("SELECT environment FROM entitlements WHERE original_transaction_id = 'orig_view_prod'").first().environment).toBe("Production");
    const productionView = await body(await call("/me", {}, token));
    expect(productionView.platforms.ios.plan).toBe("member");
    expect(productionView.platforms.ios.member_until).toBe(new Date((now + 40 * 86400) * 1000).toISOString());
    expect((await body(await call("/me", { headers: { "X-Apple-Environment": "Sandbox" } }, token))).platforms.ios.member_until)
      .toBe(new Date((now + 15 * 86400) * 1000).toISOString());
  });

  it("reports apple_subscription_active when either Apple environment is still a member", async () => {
    async function purchase(email, rows) {
      const token = await login(email);
      const account = env.DB.prepare("SELECT id FROM accounts WHERE email = ?").bind(email).first();
      for (const row of rows) {
        expect((await postTransaction(token, signJws(transactionPayload(account.id, row), testChain))).status).toBe(200);
      }
      return token;
    }
    const both = await purchase("ios-both-live@example.com", [
      { originalTransactionId: "orig_both_sand", environment: "Sandbox", transactionId: "tx_both_sand" },
      { originalTransactionId: "orig_both_prod", environment: "Production", transactionId: "tx_both_prod" },
    ]);
    expect(await body(await call("/account", { method: "DELETE" }, both))).toEqual({ ok: true, apple_subscription_active: true });

    const sandboxOnly = await purchase("ios-sand-only@example.com", [
      { originalTransactionId: "orig_sand_only", environment: "Sandbox", transactionId: "tx_sand_only" },
      { originalTransactionId: "orig_prod_dead", environment: "Production", transactionId: "tx_prod_dead", expiresDate: (now - 86400) * 1000 },
    ]);
    expect(await body(await call("/account", { method: "DELETE" }, sandboxOnly))).toEqual({ ok: true, apple_subscription_active: true });

    const productionOnly = await purchase("ios-prod-only@example.com", [
      { originalTransactionId: "orig_prod_only", environment: "Production", transactionId: "tx_prod_only" },
      { originalTransactionId: "orig_sand_dead", environment: "Sandbox", transactionId: "tx_sand_dead", expiresDate: (now - 86400) * 1000 },
    ]);
    expect(await body(await call("/account", { method: "DELETE" }, productionOnly))).toEqual({ ok: true, apple_subscription_active: true });

    const neither = await purchase("ios-neither-live@example.com", [
      { originalTransactionId: "orig_sand_gone", environment: "Sandbox", transactionId: "tx_sand_gone", expiresDate: (now - 86400) * 1000 },
      { originalTransactionId: "orig_prod_gone", environment: "Production", transactionId: "tx_prod_gone", expiresDate: (now - 86400) * 1000 },
    ]);
    expect(await body(await call("/account", { method: "DELETE" }, neither))).toEqual({ ok: true, apple_subscription_active: false });
  });

  it("does not return 500 when another original collides on the ios environment key", async () => {
    const token = await login("ios-two-original@example.com");
    const account = env.DB.prepare("SELECT id FROM accounts WHERE email = 'ios-two-original@example.com'").first();
    expect((await postTransaction(token, signJws(transactionPayload(account.id, {
      originalTransactionId: "orig_pk_a",
      transactionId: "tx_pk_a",
    }), testChain))).status).toBe(200);
    const second = await postTransaction(token, signJws(transactionPayload(account.id, {
      originalTransactionId: "orig_pk_b",
      transactionId: "tx_pk_b",
      signedDate: (now + 5) * 1000,
    }), testChain), "Sandbox");
    expect(second.status).toBe(200);
    expect((await body(second)).platforms.ios.plan).toBe("member");
    expect(env.DB.prepare("SELECT COUNT(*) AS count FROM entitlements WHERE account_id = ? AND platform = 'ios' AND environment = 'Sandbox'").bind(account.id).first().count).toBe(1);

    const raced = await withBlindIosRenewalInsert(() => postNotification(signedNotification(
      "DID_CHANGE_RENEWAL_STATUS",
      transactionPayload(account.id, { originalTransactionId: "orig_pk_c", signedDate: (now + 9) * 1000 }),
      renewalPayload("orig_pk_c", 0),
      { notificationUUID: "note-pk-blind", subtype: "AUTO_RENEW_DISABLED", signedDate: (now + 9) * 1000 },
    )));
    expect(raced.status).toBe(200);
    expect(await body(raced)).toEqual({ ok: true });
    expect(env.DB.prepare("SELECT COUNT(*) AS count FROM entitlements WHERE account_id = ? AND platform = 'ios'").bind(account.id).first().count).toBe(1);
    expect(env.DB.prepare("SELECT original_transaction_id FROM entitlements WHERE account_id = ? AND platform = 'ios'").bind(account.id).first().original_transaction_id).toBe("orig_pk_b");
  });

  it("accepts two first renewal notifications for different originals without a 500", async () => {
    const token = await login("ios-renew-race@example.com");
    const account = env.DB.prepare("SELECT id FROM accounts WHERE email = 'ios-renew-race@example.com'").first();
    const [left, right] = await Promise.all([
      postNotification(signedNotification("DID_CHANGE_RENEWAL_STATUS", transactionPayload(account.id, {
        originalTransactionId: "orig_race_left", signedDate: (now + 2) * 1000,
      }), renewalPayload("orig_race_left", 0), {
        notificationUUID: "note-race-left", subtype: "AUTO_RENEW_DISABLED", signedDate: (now + 2) * 1000,
      })),
      postNotification(signedNotification("DID_CHANGE_RENEWAL_STATUS", transactionPayload(account.id, {
        originalTransactionId: "orig_race_right", signedDate: (now + 3) * 1000,
      }), renewalPayload("orig_race_right", 1), {
        notificationUUID: "note-race-right", subtype: "AUTO_RENEW_ENABLED", signedDate: (now + 3) * 1000,
      })),
    ]);
    expect(left.status).not.toBe(500);
    expect(right.status).not.toBe(500);
    expect([left.status, right.status].every((status) => status === 200)).toBe(true);
    expect(env.DB.prepare("SELECT COUNT(*) AS count FROM entitlements WHERE account_id = ? AND platform = 'ios' AND environment = 'Sandbox'").bind(account.id).first().count).toBe(1);
  });
});
