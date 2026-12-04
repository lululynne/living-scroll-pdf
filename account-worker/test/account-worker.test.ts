import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { FakeEmailSender } from "../src/email";
import { FakePaddleClient } from "../src/paddle";
import { handleRequest, serverDayFor } from "../src/index";

const emailSender = new FakeEmailSender();
const paddle = new FakePaddleClient();
let now = Math.floor(Date.parse("2026-11-24T16:00:00.000Z") / 1000);

function clock() { return now; }

async function clearDatabase() {
  await env.DB.batch([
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
  now = Math.floor(Date.parse("2026-11-24T16:00:00.000Z") / 1000);
}

beforeEach(clearDatabase);

function request(path: string, init: RequestInit = {}, token?: string): Request {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  if (token) headers.set("Authorization", `Bearer ${token}`);
  return new Request(`https://api.example.invalid${path}`, { ...init, headers });
}

async function call(path: string, init: RequestInit = {}, token?: string) {
  return handleRequest(request(path, init, token), env, clock, { emailSender, paddleClient: paddle });
}

async function jsonResponse(response: Response): Promise<Record<string, any>> {
  return (await response.json()) as Record<string, any>;
}

async function sign(body: string, timestamp = now): Promise<string> {
  const encoder = new TextEncoder();
  const prefix = encoder.encode(`${timestamp}:`);
  const payload = encoder.encode(body);
  const signed = new Uint8Array(prefix.length + payload.length);
  signed.set(prefix);
  signed.set(payload, prefix.length);
  const key = await crypto.subtle.importKey("raw", encoder.encode(env.PADDLE_WEBHOOK_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, signed));
  return `ts=${timestamp};h1=${[...mac].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

async function login(email = "person@example.com"): Promise<string> {
  expect((await call("/auth/request-code", { method: "POST", body: JSON.stringify({ email }) })).status).toBe(200);
  const code = emailSender.messages.at(-1)?.code;
  expect(code).toMatch(/^\d{6}$/);
  const verified = await call("/auth/verify", { method: "POST", body: JSON.stringify({ email, code }) });
  expect(verified.status).toBe(200);
  return (await jsonResponse(verified)).session_token as string;
}

function transactionEvent(overrides: Record<string, unknown> = {}) {
  return {
    event_id: `evt_${Math.random()}`,
    event_type: "transaction.completed",
    occurred_at: new Date(now * 1000).toISOString(),
    data: {
      id: "txn_test",
      customer_id: "ctm_test",
      custom_data: null,
      items: [{ price: { id: "pri_test_monthly" } }],
      billing_period: {
        starts_at: new Date(now * 1000).toISOString(),
        ends_at: new Date((now + 30 * 86400) * 1000).toISOString(),
      },
      ...overrides,
    },
  };
}

describe("auth and sessions", () => {
  it("sends a six digit code, verifies it, and stores only a session hash", async () => {
    const requested = await call("/auth/request-code", { method: "POST", body: JSON.stringify({ email: "Person@Example.com" }) });
    expect(requested.status).toBe(200);
    expect(await jsonResponse(requested)).toEqual({ ok: true });
    const code = emailSender.messages[0].code;
    const verified = await call("/auth/verify", { method: "POST", body: JSON.stringify({ email: "person@example.com", code }) });
    expect(verified.status).toBe(200);
    const token = (await jsonResponse(verified)).session_token as string;
    const row = await env.DB.prepare("SELECT token_hash FROM sessions").first<{ token_hash: string }>();
    expect(row?.token_hash).toBeTruthy();
    expect(row?.token_hash).not.toBe(token);
  });

  it("rejects wrong, expired, and sixth-attempt codes", async () => {
    await call("/auth/request-code", { method: "POST", body: JSON.stringify({ email: "wrong@example.com" }) });
    const wrong = await call("/auth/verify", { method: "POST", body: JSON.stringify({ email: "wrong@example.com", code: "000000" }) });
    expect(wrong.status).toBe(400);
    for (let i = 0; i < 4; i += 1) await call("/auth/verify", { method: "POST", body: JSON.stringify({ email: "wrong@example.com", code: "000000" }) });
    expect((await call("/auth/verify", { method: "POST", body: JSON.stringify({ email: "wrong@example.com", code: "000000" }) })).status).toBe(429);

    await call("/auth/request-code", { method: "POST", body: JSON.stringify({ email: "expired@example.com" }) });
    now += 601;
    const expired = await call("/auth/verify", { method: "POST", headers: { "CF-Connecting-IP": "198.51.100.2" }, body: JSON.stringify({ email: "expired@example.com", code: emailSender.messages.at(-1)?.code }) });
    expect(expired.status).toBe(400);
    expect((await jsonResponse(expired)).error).toBe("code_expired");
  });

  it("invalidates older codes and keeps concurrent attempts at five", async () => {
    await call("/auth/request-code", { method: "POST", body: JSON.stringify({ email: "rotate@example.com" }) });
    const firstCode = emailSender.messages.at(-1)?.code;
    await call("/auth/request-code", { method: "POST", body: JSON.stringify({ email: "rotate@example.com" }) });
    const secondCode = emailSender.messages.at(-1)?.code;
    expect((await call("/auth/verify", { method: "POST", body: JSON.stringify({ email: "rotate@example.com", code: firstCode }) })).status).toBe(400);
    expect((await call("/auth/verify", { method: "POST", body: JSON.stringify({ email: "rotate@example.com", code: secondCode }) })).status).toBe(200);

    await call("/auth/request-code", { method: "POST", body: JSON.stringify({ email: "concurrent@example.com" }) });
    await Promise.all(Array.from({ length: 10 }, () => call("/auth/verify", {
      method: "POST",
      body: JSON.stringify({ email: "concurrent@example.com", code: "000000" }),
    })));
    const row = await env.DB.prepare("SELECT attempts FROM auth_codes WHERE email = 'concurrent@example.com'").first<{ attempts: number }>();
    expect(row?.attempts).toBeLessThanOrEqual(5);
  });

  it("rate limits by email and IP, renews sessions, and logs out", async () => {
    for (let i = 0; i < 5; i += 1) {
      const response = await call("/auth/request-code", { method: "POST", headers: { "CF-Connecting-IP": "198.51.100.1" }, body: JSON.stringify({ email: `rate${i}@example.com` }) });
      expect(response.status).toBe(200);
    }
    expect((await call("/auth/request-code", { method: "POST", headers: { "CF-Connecting-IP": "198.51.100.1" }, body: JSON.stringify({ email: "rate5@example.com" }) })).status).toBe(429);
    const token = await login("logout@example.com");
    const me = await call("/me", {}, token);
    expect(me.status).toBe(200);
    expect((await jsonResponse(me)).email).toBe("logout@example.com");
    const session = await env.DB.prepare("SELECT expires_at FROM sessions").first<{ expires_at: number }>();
    expect(session?.expires_at).toBe(now + 180 * 86400);
    expect((await call("/auth/logout", { method: "POST" }, token)).status).toBe(200);
    expect((await call("/me", {}, token)).status).toBe(401);
  });
});

describe("usage", () => {
  it("counts successful captures idempotently and blocks the sixth", async () => {
    const token = await login("quota@example.com");
    for (let i = 0; i < 5; i += 1) {
      const response = await call("/usage/consume", { method: "POST", body: JSON.stringify({ capture_id: `capture-${i}` }) }, token);
      expect(response.status).toBe(200);
    }
    const replay = await call("/usage/consume", { method: "POST", body: JSON.stringify({ capture_id: "capture-0" }) }, token);
    expect(replay.status).toBe(200);
    expect((await jsonResponse(replay)).duplicate).toBe(true);
    const blocked = await call("/usage/consume", { method: "POST", body: JSON.stringify({ capture_id: "capture-5" }) }, token);
    expect(blocked.status).toBe(429);
    const usage = await env.DB.prepare("SELECT used FROM usage_daily").first<{ used: number }>();
    expect(usage?.used).toBe(5);
  });

  it("counts offline captures on their Shanghai day even after the free limit", async () => {
    const token = await login("offline-over-limit@example.com");
    for (let i = 0; i < 5; i += 1) {
      expect((await call("/usage/consume", { method: "POST", body: JSON.stringify({ capture_id: `online-${i}` }) }, token)).status).toBe(200);
    }
    const response = await call("/usage/reconcile", {
      method: "POST",
      body: JSON.stringify({ events: [
        { capture_id: "offline-over-1", at: new Date(now * 1000).toISOString() },
        { capture_id: "offline-over-2", at: now },
      ] }),
    }, token);
    expect(response.status).toBe(200);
    expect((await jsonResponse(response)).acknowledged_capture_ids).toEqual(["offline-over-1", "offline-over-2"]);
    const usage = await env.DB.prepare("SELECT used FROM usage_daily").first<{ used: number }>();
    expect(usage?.used).toBe(7);
    expect((await call("/usage/consume", { method: "POST", body: JSON.stringify({ capture_id: "after-offline" }) }, token)).status).toBe(429);
  });

  it("resets on the Asia/Shanghai midnight and reconciles without追扣", async () => {
    expect(serverDayFor(Date.parse("2026-11-24T15:59:59.000Z") / 1000)).toBe("2026-11-24");
    expect(serverDayFor(Date.parse("2026-11-24T16:00:00.000Z") / 1000)).toBe("2026-11-25");
    const token = await login("reconcile@example.com");
    const response = await call("/usage/reconcile", { method: "POST", body: JSON.stringify({ events: [
      { capture_id: "offline-1", at: "2026-11-24T15:59:00Z" },
      { capture_id: "offline-1", at: "2026-11-24T15:59:00Z" },
      { capture_id: "offline-2", at: Date.parse("2026-11-24T15:58:00Z") / 1000 },
    ] }) }, token);
    expect(response.status).toBe(200);
    const body = await jsonResponse(response);
    expect(body.me.today_used).toBe(0);
    expect(body.acknowledged_capture_ids).toEqual(["offline-1", "offline-2"]);
    const rows = await env.DB.prepare("SELECT COUNT(*) AS count FROM reconcile_events").first<{ count: number }>();
    expect(rows?.count).toBe(2);
    const offlineUsage = await env.DB.prepare("SELECT used FROM usage_daily WHERE server_day = '2026-11-24'").first<{ used: number }>();
    expect(offlineUsage?.used).toBe(2);
  });

  it("does not charge a member", async () => {
    const token = await login("member@example.com");
    const account = await env.DB.prepare("SELECT id FROM accounts WHERE email = 'member@example.com'").first<{ id: string }>();
    await env.DB.prepare("UPDATE accounts SET plan = 'member', member_until = ? WHERE id = ?")
      .bind(new Date((now + 86400) * 1000).toISOString(), account?.id).run();
    const response = await call("/usage/consume", { method: "POST", body: JSON.stringify({ capture_id: "member-capture" }) }, token);
    expect(response.status).toBe(200);
    expect((await jsonResponse(response)).charged).toBe(false);
    expect((await env.DB.prepare("SELECT COUNT(*) AS count FROM usage_events").first<{ count: number }>())?.count).toBe(0);
  });
});

describe("Paddle webhooks", () => {
  it("accepts a valid signature, rejects tampering and stale signatures", async () => {
    const token = await login("signature@example.com");
    const checkout = await jsonResponse(await call("/billing/checkout", { method: "POST", body: JSON.stringify({ plan: "monthly" }) }, token));
    await call("/billing/checkout/redeem", { method: "POST", body: JSON.stringify({ ticket: checkout.ticket, source: "test-signature" }) });
    const account = await env.DB.prepare("SELECT id FROM accounts WHERE email = 'signature@example.com'").first<{ id: string }>();
    const body = JSON.stringify(transactionEvent({ id: "txn_sig", subscription_id: "sub_sig", custom_data: checkout.custom_data }));
    const valid = await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await sign(body) }, body });
    expect(valid.status).toBe(200);
    const staleHeader = await sign(body, now - 301);
    expect((await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": staleHeader }, body })).status).toBe(401);
    expect((await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await sign(body) }, body: body.replace("transaction.completed", "transaction.changed") })).status).toBe(401);
  });

  it("is idempotent and keeps newer subscription events over older ones", async () => {
    const token = await login("billing@example.com");
    const account = await env.DB.prepare("SELECT id FROM accounts WHERE email = 'billing@example.com'").first<{ id: string }>();
    const checkout = await jsonResponse(await call("/billing/checkout", { method: "POST", body: JSON.stringify({ plan: "monthly" }) }, token));
    expect((await call("/billing/checkout/redeem", { method: "POST", body: JSON.stringify({ ticket: checkout.ticket, source: "test-webhook" }) })).status).toBe(200);
    const first = transactionEvent({ id: "txn_order", subscription_id: "sub_order", custom_data: checkout.custom_data, status: "active" });
    const firstBody = JSON.stringify(first);
    expect((await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await sign(firstBody) }, body: firstBody })).status).toBe(200);
    expect((await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await sign(firstBody) }, body: firstBody })).status).toBe(200);
    const oldOccurred = new Date((now - 100) * 1000).toISOString();
    const old = { ...first, event_id: "evt_old", occurred_at: oldOccurred, data: { ...first.data as Record<string, unknown>, billing_period: { ends_at: new Date((now + 2 * 86400) * 1000).toISOString() } } };
    const oldBody = JSON.stringify(old);
    await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await sign(oldBody) }, body: oldBody });
    const row = await env.DB.prepare("SELECT member_until FROM accounts WHERE id = ?").bind(account?.id).first<{ member_until: string }>();
    expect(Date.parse(row?.member_until ?? "") / 1000).toBeGreaterThan(now + 20 * 86400);
    void token;
  });

  it("handles canceled and past_due through period end, and logs unknown prices", async () => {
    const token = await login("status@example.com");
    const account = await env.DB.prepare("SELECT id FROM accounts WHERE email = 'status@example.com'").first<{ id: string }>();
    const checkout = await jsonResponse(await call("/billing/checkout", { method: "POST", body: JSON.stringify({ plan: "monthly" }) }, token));
    await call("/billing/checkout/redeem", { method: "POST", body: JSON.stringify({ ticket: checkout.ticket, source: "test-status" }) });
    const ends = new Date((now + 3 * 86400) * 1000).toISOString();
    for (const [index, eventType] of ["subscription.canceled", "subscription.past_due"] .entries()) {
      const event = { event_id: `evt_status_${index}`, event_type: eventType, occurred_at: new Date((now + index + 1) * 1000).toISOString(), data: { id: `sub_status_${index}`, customer_id: "ctm_status", custom_data: checkout.custom_data, status: eventType.slice("subscription.".length), items: [{ price: { id: "pri_test_monthly" } }], current_billing_period: { ends_at: ends } } };
      const body = JSON.stringify(event);
      expect((await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await sign(body, now + index + 1) }, body })).status).toBe(200);
    }
    const accountRow = await env.DB.prepare("SELECT plan, member_until FROM accounts WHERE id = ?").bind(account?.id).first<{ plan: string; member_until: string }>();
    expect(accountRow?.plan).toBe("member");
    expect(accountRow?.member_until).toBe(ends);
    const unknown = transactionEvent({ id: "txn_unknown", custom_data: { account_id: account?.id }, items: [{ price: { id: "pri_unknown" } }] });
    const unknownBody = JSON.stringify(unknown);
    expect((await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await sign(unknownBody) }, body: unknownBody })).status).toBe(200);
    expect((await env.DB.prepare("SELECT kind FROM webhook_logs WHERE kind = 'unknown_price'").first<{ kind: string }>())?.kind).toBe("unknown_price");
    void token;
  });

  it("uses only an unbound verified email as a fallback and orders equal timestamps by event id", async () => {
    await login("email-fallback@example.com");
    const fallbackEvent = transactionEvent({
      id: "sub_email_fallback",
      email: "email-fallback@example.com",
      customer_id: "ctm_email_fallback",
      custom_data: null,
    });
    const fallbackBody = JSON.stringify(fallbackEvent);
    expect((await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await sign(fallbackBody) }, body: fallbackBody })).status).toBe(200);
    const fallbackAccount = await env.DB.prepare("SELECT paddle_customer_id FROM accounts WHERE email = 'email-fallback@example.com'").first<{ paddle_customer_id: string }>();
    expect(fallbackAccount?.paddle_customer_id).toBe("ctm_email_fallback");

    const token = await login("bound-email@example.com");
    const account = await env.DB.prepare("SELECT id FROM accounts WHERE email = 'bound-email@example.com'").first<{ id: string }>();
    const checkout = await jsonResponse(await call("/billing/checkout", { method: "POST", body: JSON.stringify({ plan: "monthly" }) }, token));
    await call("/billing/checkout/redeem", { method: "POST", body: JSON.stringify({ ticket: checkout.ticket, source: "test-tie" }) });
    const boundEvent = transactionEvent({ id: "txn_bound", subscription_id: "sub_bound", customer_id: "ctm_bound", custom_data: checkout.custom_data });
    const boundBody = JSON.stringify(boundEvent);
    expect((await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await sign(boundBody) }, body: boundBody })).status).toBe(200);
    const hijackEvent = transactionEvent({ id: "sub_hijack", email: "bound-email@example.com", customer_id: "ctm_attacker", custom_data: null });
    const hijackBody = JSON.stringify(hijackEvent);
    expect((await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await sign(hijackBody) }, body: hijackBody })).status).toBe(503);
    // sub_tie has its own checkout: a ticket proves one subscription only (revision 16).
    const tieCheckout = await jsonResponse(await call("/billing/checkout", { method: "POST", body: JSON.stringify({ plan: "monthly" }) }, token));
    await call("/billing/checkout/redeem", { method: "POST", body: JSON.stringify({ ticket: tieCheckout.ticket, source: "test-tie" }) });
    const tieTime = new Date(now * 1000).toISOString();
    const first = { event_id: "evt_tie_a", event_type: "subscription.updated", occurred_at: tieTime, data: { id: "sub_tie", customer_id: "ctm_tie", custom_data: tieCheckout.custom_data, items: [{ price: { id: "pri_test_monthly" } }], current_billing_period: { ends_at: new Date((now + 10 * 86400) * 1000).toISOString() } } };
    const second = { ...first, event_id: "evt_tie_b", data: { ...first.data, current_billing_period: { ends_at: new Date((now + 20 * 86400) * 1000).toISOString() } } };
    for (const event of [first, second]) {
      const body = JSON.stringify(event);
      expect((await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await sign(body) }, body })).status).toBe(200);
    }
    // Equal timestamps: the larger event id wins on the subscription row.
    const row = await env.DB.prepare("SELECT current_period_ends_at, event_id FROM subscriptions WHERE id = 'sub_tie'").first<{ current_period_ends_at: string; event_id: string }>();
    expect(row?.event_id).toBe("evt_tie_b");
    expect(Date.parse(row?.current_period_ends_at ?? "") / 1000).toBe(now + 20 * 86400);
  });
});

describe("checkout and account deletion", () => {
  it("creates a ten-minute one-time checkout ticket", async () => {
    const token = await login("checkout@example.com");
    const created = await call("/billing/checkout", { method: "POST", body: JSON.stringify({ plan: "monthly" }) }, token);
    expect(created.status).toBe(200);
    const ticket = (await jsonResponse(created)).ticket as string;
    const redeemed = await call("/billing/checkout/redeem", { method: "POST", body: JSON.stringify({ ticket, source: "test-checkout" }) });
    expect(redeemed.status).toBe(200);
    expect((await jsonResponse(redeemed)).price_id).toBe("pri_test_monthly");
    expect((await env.DB.prepare("SELECT redeemed_source FROM checkout_tickets WHERE used_at IS NOT NULL").first<{ redeemed_source: string }>())?.redeemed_source).toBe("test-checkout");
    expect((await call("/billing/checkout/redeem", { method: "POST", body: JSON.stringify({ ticket }) })).status).toBe(410);
  });

  it("refuses deletion with 409 while a Paddle subscription bills, deletes once it is canceled (revision 15)", async () => {
    const token = await login("delete@example.com");
    const account = await env.DB.prepare("SELECT id FROM accounts WHERE email = 'delete@example.com'").first<{ id: string }>();
    await call("/auth/request-code", { method: "POST", body: JSON.stringify({ email: "delete@example.com" }) });
    await env.DB.prepare("INSERT INTO subscriptions (id, account_id, source, paddle_customer_id, price_id, status, current_period_ends_at, occurred_at, updated_at, attribution) VALUES (?, ?, 'paddle', ?, ?, 'active', ?, ?, ?, 'hard')")
      .bind("sub_delete", account?.id, "ctm_delete", "pri_test_monthly", new Date((now + 86400) * 1000).toISOString(), now, now).run();
    now += 1;
    // Deletion asks Paddle itself (revision 16).
    paddle.subscriptionsByCustomer.set("ctm_delete", [{ id: "sub_delete", status: "active", scheduledChange: null }]);
    const refused = await call("/account", { method: "DELETE" }, token);
    expect(refused.status).toBe(409);
    expect((await jsonResponse(refused)).error).toBe("subscription_active");
    expect((await env.DB.prepare("SELECT COUNT(*) AS count FROM accounts WHERE email = 'delete@example.com'").first<{ count: number }>())?.count).toBe(1);
    paddle.subscriptionsByCustomer.set("ctm_delete", [{ id: "sub_delete", status: "canceled", scheduledChange: null }]);
    expect((await call("/account", { method: "DELETE" }, token)).status).toBe(200);
    expect((await env.DB.prepare("SELECT COUNT(*) AS count FROM accounts WHERE email = 'delete@example.com'").first<{ count: number }>())?.count).toBe(0);
    expect((await env.DB.prepare("SELECT COUNT(*) AS count FROM auth_codes WHERE email = 'delete@example.com'").first<{ count: number }>())?.count).toBe(0);
    const oldSubscription = transactionEvent({ id: "sub_delete", subscription_id: "sub_delete", email: "delete@example.com", customer_id: "ctm_delete", custom_data: null });
    const oldSubscriptionBody = JSON.stringify(oldSubscription);
    expect((await call("/paddle/webhook", { method: "POST", headers: { "Paddle-Signature": await sign(oldSubscriptionBody) }, body: oldSubscriptionBody })).status).toBe(200);
    expect((await env.DB.prepare("SELECT COUNT(*) AS count FROM accounts WHERE email = 'delete@example.com'").first<{ count: number }>())?.count).toBe(0);
  });
});
