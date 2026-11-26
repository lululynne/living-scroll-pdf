import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { handleRequest, serverDayFor } from "../src/index.ts";
import { FakeEmailSender } from "../src/email.ts";
import { FakePaddleClient, FetchPaddleClient } from "../src/paddle.ts";

class Prepared {
  constructor(db, sql, values = []) {
    this.db = db;
    this.sql = sql;
    this.values = values;
  }
  bind(...values) { return new Prepared(this.db, this.sql, values); }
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

async function call(path, init = {}, token) {
  return handleRequest(request(path, init, token), env, () => now, { emailSender, paddleClient: paddle });
}

async function body(response) { return response.json(); }

async function clear() {
  env.DB.batch([
    env.DB.prepare("DELETE FROM deleted_paddle_subscriptions"),
    env.DB.prepare("DELETE FROM reconcile_events"),
    env.DB.prepare("DELETE FROM usage_events"),
    env.DB.prepare("DELETE FROM usage_daily"),
    env.DB.prepare("DELETE FROM checkout_tickets"),
    env.DB.prepare("DELETE FROM subscriptions"),
    env.DB.prepare("DELETE FROM webhook_logs"),
    env.DB.prepare("DELETE FROM webhook_events"),
    env.DB.prepare("DELETE FROM sessions"),
    env.DB.prepare("DELETE FROM auth_codes"),
    env.DB.prepare("DELETE FROM rate_limits"),
    env.DB.prepare("DELETE FROM accounts"),
  ]);
  emailSender.messages.splice(0);
  paddle.canceled.splice(0);
  paddle.portals.splice(0);
  paddle.customerEmails.clear();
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
  return {
    event_id: `evt_${crypto.randomUUID()}`,
    event_type: "transaction.completed",
    occurred_at: new Date(now * 1000).toISOString(),
    data: {
      id: "sub_test",
      customer_id: "ctm_test",
      items: [{ price: { id: "pri_test_monthly" } }],
      billing_period: { ends_at: new Date((now + 30 * 86400) * 1000).toISOString() },
      ...overrides,
    },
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
    const first = event({ custom_data: { account_id: account.id } });
    const payload = JSON.stringify(first);
    expect((await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await sign(payload) }, body: payload })).status).toBe(200);
    expect((await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await sign(payload) }, body: payload })).status).toBe(200);
    now += 1;
    const transaction = event({ id: "txn_real", subscription_id: "sub_real", custom_data: { account_id: account.id } });
    const transactionPayload = JSON.stringify(transaction);
    expect((await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await sign(transactionPayload) }, body: transactionPayload })).status).toBe(200);
    expect(env.DB.prepare("SELECT id FROM subscriptions WHERE account_id = ? AND id = 'sub_real'").bind(account.id).first().id).toBe("sub_real");
    expect((await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await sign(payload, now - 301) }, body: payload })).status).toBe(401);
    const old = { ...first, event_id: "evt_old", occurred_at: new Date((now - 100) * 1000).toISOString(), data: { ...first.data, billing_period: { ends_at: new Date((now + 2 * 86400) * 1000).toISOString() } } };
    const oldPayload = JSON.stringify(old);
    await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await sign(oldPayload, now - 100) }, body: oldPayload });
    expect(Date.parse(env.DB.prepare("SELECT member_until FROM accounts WHERE id = ?").bind(account.id).first().member_until) / 1000).toBeGreaterThan(now + 20 * 86400);
    for (const [index, type] of ["subscription.canceled", "subscription.past_due"].entries()) {
      const statusEvent = { event_id: `evt_status_${index}`, event_type: type, occurred_at: new Date((now + index + 1) * 1000).toISOString(), data: { id: `sub_status_${index}`, custom_data: { account_id: account.id }, items: [{ price: { id: "pri_test_monthly" } }], current_billing_period: { ends_at: new Date((now + 3 * 86400) * 1000).toISOString() } } };
      const statusPayload = JSON.stringify(statusEvent);
      await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await sign(statusPayload, now + index + 1) }, body: statusPayload });
    }
    const unknown = event({ id: "txn_unknown", custom_data: { account_id: account.id }, items: [{ price: { id: "pri_unknown" } }] });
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
      custom_data: { account_id: account.id },
    });
    const transactionOnlyPayload = JSON.stringify(transactionOnly);
    expect((await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await sign(transactionOnlyPayload) }, body: transactionOnlyPayload })).status).toBe(200);
    expect(env.DB.prepare("SELECT status FROM subscriptions WHERE id = 'sub_transaction_only'").first().status).toBe("active");

    const created = subscriptionEvent("subscription.created", {
      id: "sub_trialing",
      custom_data: { account_id: account.id },
      current_billing_period: { ends_at: new Date((now + 20 * 86400) * 1000).toISOString() },
    });
    const createdPayload = JSON.stringify(created);
    expect((await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await sign(createdPayload) }, body: createdPayload })).status).toBe(200);

    now += 1;
    const completed = event({
      id: "txn_trialing",
      subscription_id: "sub_trialing",
      status: "completed",
      custom_data: { account_id: account.id },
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
      custom_data: { account_id: account.id },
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
      custom_data: { account_id: account.id },
      current_billing_period: { ends_at: longEnd },
    });
    const longPayload = JSON.stringify(long);
    expect((await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await sign(longPayload) }, body: longPayload })).status).toBe(200);

    now += 1;
    const short = subscriptionEvent("subscription.created", {
      id: "sub_short_period",
      custom_data: { account_id: account.id },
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

  it("redeems checkout tickets once and cancels before deleting an account", async () => {
    const token = await login("checkout@example.com");
    const checkout = await body(await call("/billing/checkout", { method: "POST", body: JSON.stringify({ plan: "monthly" }) }, token));
    expect((await body(await call("/billing/checkout/redeem", { method: "POST", body: JSON.stringify({ ticket: checkout.ticket }) }))).price_id).toBe("pri_test_monthly");
    expect((await call("/billing/checkout/redeem", { method: "POST", body: JSON.stringify({ ticket: checkout.ticket }) })).status).toBe(410);
    const account = env.DB.prepare("SELECT id FROM accounts WHERE email = 'checkout@example.com'").first();
    env.DB.prepare("INSERT INTO subscriptions (id, account_id, source, paddle_customer_id, price_id, status, current_period_ends_at, occurred_at, updated_at) VALUES (?, ?, 'paddle', ?, ?, 'active', ?, ?, ?)").bind("sub_delete", account.id, "ctm_delete", "pri_test_monthly", new Date((now + 86400) * 1000).toISOString(), now, now).run();
    env.DB.prepare("INSERT INTO usage_daily (account_id, server_day, used) VALUES (?, ?, 1)").bind(account.id, "2026-11-25").run();
    env.DB.prepare("INSERT INTO usage_events (account_id, capture_id, server_day, marker, recorded_at) VALUES (?, ?, ?, ?, ?)").bind(account.id, "delete-capture", "2026-11-25", "marker", now).run();
    env.DB.prepare("INSERT INTO reconcile_events (account_id, capture_id, captured_at, received_at) VALUES (?, ?, ?, ?)").bind(account.id, "delete-offline", "2026-11-25T00:00:00Z", now).run();
    expect((await call("/account", { method: "DELETE" }, token)).status).toBe(200);
    expect(paddle.canceled).toEqual(["sub_delete"]);
    expect(env.DB.prepare("SELECT COUNT(*) AS count FROM sessions WHERE account_id = ?").bind(account.id).first().count).toBe(0);
    expect(env.DB.prepare("SELECT COUNT(*) AS count FROM usage_daily WHERE account_id = ?").bind(account.id).first().count).toBe(0);
    expect(env.DB.prepare("SELECT COUNT(*) AS count FROM usage_events WHERE account_id = ?").bind(account.id).first().count).toBe(0);
    expect(env.DB.prepare("SELECT COUNT(*) AS count FROM reconcile_events WHERE account_id = ?").bind(account.id).first().count).toBe(0);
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
    const valid = event({ id: "sub_bound", customer_id: "ctm_bound", custom_data: { account_id: account.id } });
    const validBody = JSON.stringify(valid);
    expect((await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await sign(validBody) }, body: validBody })).status).toBe(200);
    const hijack = event({ id: "sub_hijack", email: "bound-email@example.com", customer_id: "ctm_attacker", custom_data: null });
    const hijackBody = JSON.stringify(hijack);
    expect((await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await sign(hijackBody) }, body: hijackBody })).status).toBe(503);
  });

  it("tombstones deleted subscriptions and removes old auth codes", async () => {
    const token = await login("deleted@example.com");
    const account = env.DB.prepare("SELECT id FROM accounts WHERE email = 'deleted@example.com'").first();
    await call("/auth/request-code", { method: "POST", body: JSON.stringify({ email: "deleted@example.com" }) });
    env.DB.prepare("INSERT INTO subscriptions (id, account_id, source, paddle_customer_id, price_id, status, current_period_ends_at, occurred_at, updated_at) VALUES (?, ?, 'paddle', ?, ?, 'active', ?, ?, ?)")
      .bind("sub_deleted", account.id, "ctm_deleted", "pri_test_monthly", new Date((now + 86400) * 1000).toISOString(), now, now).run();
    expect((await call("/account", { method: "DELETE" }, token)).status).toBe(200);
    expect(env.DB.prepare("SELECT COUNT(*) AS count FROM auth_codes WHERE email = 'deleted@example.com'").first().count).toBe(0);
    const old = event({ id: "sub_deleted", subscription_id: "sub_deleted", email: "deleted@example.com", customer_id: "ctm_deleted", custom_data: null });
    const oldBody = JSON.stringify(old);
    expect((await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await sign(oldBody) }, body: oldBody })).status).toBe(200);
    expect(env.DB.prepare("SELECT COUNT(*) AS count FROM accounts WHERE email = 'deleted@example.com'").first().count).toBe(0);
  });
});
