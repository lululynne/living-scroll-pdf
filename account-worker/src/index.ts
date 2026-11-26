import { CloudflareEmailSender, type EmailSender } from "./email";
import {
  bearerToken,
  clientIp,
  hashSecret,
  isEmail,
  normalizeEmail,
  randomCode,
  randomToken,
  sha256,
} from "./crypto";
import {
  FetchPaddleClient,
  type PaddleClient,
  customerIdOf,
  customAccountId,
  emailOf,
  eventId,
  firstPriceId,
  occurredAtSeconds,
  periodEndsAt,
  planForPrice,
  priceIdOf,
  stringValue,
  verifyPaddleSignature,
  type BillingPlan,
  asRecord,
} from "./paddle";

const FREE_DAILY_LIMIT = 5;
const CODE_TTL_SECONDS = 10 * 60;
const CODE_MAX_ATTEMPTS = 5;
const SESSION_TTL_SECONDS = 180 * 24 * 60 * 60;
const CHECKOUT_TTL_SECONDS = 10 * 60;
const OFFLINE_GRACE_SECONDS = 7 * 24 * 60 * 60;
const DEFAULT_WEB_ORIGIN = "https://scroll.mymomentsmaker.com";
const DEFAULT_EMAIL_FROM = "no-reply@example.invalid";
const SUPPORTED_PADDLE_EVENTS = new Set([
  "transaction.completed",
  "subscription.created",
  "subscription.updated",
  "subscription.activated",
  "subscription.canceled",
  "subscription.past_due",
  "subscription.paused",
]);

export type Clock = () => number;

export type WorkerServices = {
  emailSender?: EmailSender;
  paddleClient?: PaddleClient;
};

type AccountRow = {
  id: string;
  email: string;
  plan: "free" | "member";
  member_until: string | null;
  membership_verified_at: number | null;
  membership_event_at: number | null;
  membership_event_id: string | null;
  paddle_customer_id: string | null;
};

type SubscriptionRow = {
  id: string;
  account_id: string;
  paddle_customer_id: string | null;
  status: string;
  current_period_ends_at: string | null;
  occurred_at: number;
  event_id: string | null;
};

type SessionContext = {
  account: AccountRow;
  tokenHash: string;
};

type RequestBody = Record<string, unknown>;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return handleRequest(request, env);
  },
} satisfies ExportedHandler<Env>;

export async function handleRequest(
  request: Request,
  env: Env,
  clock: Clock = () => Math.floor(Date.now() / 1000),
  services: WorkerServices = {},
): Promise<Response> {
  const now = clock();
  const origin = env.WEB_ORIGIN || DEFAULT_WEB_ORIGIN;
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }
  try {
    const url = new URL(request.url);
    const path = url.pathname;
    if (request.method === "POST" && path === "/auth/request-code") return requestCode(request, env, now, origin, services);
    if (request.method === "POST" && path === "/auth/verify") return verifyCode(request, env, now, origin);
    if (request.method === "POST" && path === "/auth/logout") return logout(request, env, now, origin);
    if (request.method === "GET" && path === "/me") return me(request, env, now, origin);
    if (request.method === "POST" && path === "/usage/consume") return consume(request, env, now, origin);
    if (request.method === "POST" && path === "/usage/reconcile") return reconcile(request, env, now, origin);
    if (request.method === "POST" && path === "/billing/checkout") return checkout(request, env, now, origin);
    if (request.method === "POST" && path === "/billing/checkout/redeem") return redeemCheckout(request, env, now, origin);
    if (request.method === "GET" && path === "/billing/portal") return portal(request, env, now, origin, services);
    if (request.method === "POST" && path === "/paddle/webhook") return paddleWebhook(request, env, now, origin, services);
    if (request.method === "DELETE" && path === "/account") return deleteAccount(request, env, now, origin, services);
    return json({ error: "not_found" }, 404, origin);
  } catch (error) {
    console.error(JSON.stringify({ kind: "unhandled", error: String(error) }));
    return json({ error: "server_error" }, 500, origin);
  }
}

function corsHeaders(origin: string): Record<string, string> {
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-headers": "Authorization, Content-Type, Paddle-Signature",
    "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
    "access-control-max-age": "600",
  };
}

function json(body: unknown, status: number, origin: string): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders(origin),
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

async function readJson(request: Request): Promise<RequestBody | null> {
  try {
    const value = (await request.json()) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as RequestBody) : null;
  } catch {
    return null;
  }
}

function pepper(env: Env): string {
  if (!env.SESSION_PEPPER) throw new Error("SESSION_PEPPER is not configured");
  return env.SESSION_PEPPER;
}

function serverDay(timestamp: number): string {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return formatter.format(new Date(timestamp * 1000));
}

export function serverDayFor(timestamp: number): string {
  return serverDay(timestamp);
}

function capturedAtSeconds(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return Math.floor(value);
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (!raw || raw.length > 80) return null;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const seconds = Number(raw);
    return Number.isFinite(seconds) ? Math.floor(seconds) : null;
  }
  const milliseconds = Date.parse(raw);
  return Number.isFinite(milliseconds) ? Math.floor(milliseconds / 1000) : null;
}

function rateLimitConfig(env: Env): { max: number; window: number } {
  const max = Number(env.AUTH_REQUEST_LIMIT || 5);
  const window = Number(env.AUTH_REQUEST_WINDOW_SECONDS || 900);
  return {
    max: Number.isSafeInteger(max) && max > 0 ? max : 5,
    window: Number.isSafeInteger(window) && window > 0 ? window : 900,
  };
}

async function overRateLimit(db: D1Database, key: string, now: number, env: Env): Promise<boolean> {
  const { max, window } = rateLimitConfig(env);
  const bucket = Math.floor(now / window);
  await db.prepare(
    "INSERT INTO rate_limits (bucket_key, bucket, count) VALUES (?, ?, 1) ON CONFLICT(bucket_key, bucket) DO UPDATE SET count = count + 1",
  ).bind(key, bucket).run();
  const row = await db.prepare("SELECT count FROM rate_limits WHERE bucket_key = ? AND bucket = ?")
    .bind(key, bucket).first<{ count: number }>();
  return (row?.count ?? 0) > max;
}

async function requestCode(
  request: Request,
  env: Env,
  now: number,
  origin: string,
  services: WorkerServices,
): Promise<Response> {
  const body = await readJson(request);
  const email = normalizeEmail(body?.email);
  if (!isEmail(email)) return json({ error: "invalid_email" }, 400, origin);
  const emailKey = `email:${await hashSecret(email, pepper(env))}`;
  const ipKey = `ip:${await hashSecret(clientIp(request), pepper(env))}`;
  const emailLimited = await overRateLimit(env.DB, emailKey, now, env);
  const ipLimited = await overRateLimit(env.DB, ipKey, now, env);
  if (emailLimited || ipLimited) {
    return json({ error: "rate_limited" }, 429, origin);
  }
  const code = randomCode();
  await env.DB.prepare("UPDATE auth_codes SET used_at = ? WHERE email = ? AND used_at IS NULL")
    .bind(now, email).run();
  await env.DB.prepare(
    "INSERT INTO auth_codes (id, email, code_hash, attempts, expires_at, created_at) VALUES (?, ?, ?, 0, ?, ?)",
  ).bind(crypto.randomUUID(), email, await hashSecret(`${email}:${code}`, pepper(env)), now + CODE_TTL_SECONDS, now).run();
  const sender = services.emailSender ?? new CloudflareEmailSender(env.EMAIL_SENDER, env.EMAIL_FROM || DEFAULT_EMAIL_FROM);
  try {
    await sender.sendLoginCode({ to: email, code });
  } catch (error) {
    console.error(JSON.stringify({ kind: "email_send_failed", error: String(error) }));
    return json({ error: "email_unavailable" }, 503, origin);
  }
  // The response is deliberately identical for every valid address.
  return json({ ok: true }, 200, origin);
}

async function verifyCode(request: Request, env: Env, now: number, origin: string): Promise<Response> {
  const body = await readJson(request);
  const email = normalizeEmail(body?.email);
  const code = typeof body?.code === "string" ? body.code.trim() : "";
  if (!isEmail(email) || !/^\d{6}$/.test(code)) return json({ error: "invalid_code" }, 400, origin);
  const emailLimited = await overRateLimit(env.DB, `verify:email:${await hashSecret(email, pepper(env))}`, now, env);
  const ipLimited = await overRateLimit(env.DB, `verify:ip:${await hashSecret(clientIp(request), pepper(env))}`, now, env);
  if (emailLimited || ipLimited) return json({ error: "rate_limited" }, 429, origin);
  const row = await env.DB.prepare(
    "SELECT id, code_hash, attempts, expires_at FROM auth_codes WHERE email = ? AND used_at IS NULL ORDER BY created_at DESC LIMIT 1",
  ).bind(email).first<{ id: string; code_hash: string; attempts: number; expires_at: number }>();
  if (!row) return json({ error: "invalid_code" }, 400, origin);
  if (row.attempts >= CODE_MAX_ATTEMPTS) return json({ error: "code_attempts_exceeded" }, 429, origin);
  if (row.expires_at <= now) return json({ error: "code_expired" }, 400, origin);
  const expected = await hashSecret(`${email}:${code}`, pepper(env));
  if (expected !== row.code_hash) {
    const incremented = await env.DB.prepare(
      "UPDATE auth_codes SET attempts = attempts + 1 WHERE id = ? AND used_at IS NULL AND attempts < ?",
    )
      .bind(row.id, CODE_MAX_ATTEMPTS).run();
    if ((incremented.meta.changes ?? 0) !== 1) return json({ error: "code_attempts_exceeded" }, 429, origin);
    const attempts = row.attempts + 1;
    return json({ error: attempts >= CODE_MAX_ATTEMPTS ? "code_attempts_exceeded" : "invalid_code" },
      attempts >= CODE_MAX_ATTEMPTS ? 429 : 400, origin);
  }
  const marked = await env.DB.prepare(
    "UPDATE auth_codes SET used_at = ? WHERE id = ? AND used_at IS NULL AND attempts < ?",
  )
      .bind(now, row.id, CODE_MAX_ATTEMPTS).run();
  if ((marked.meta.changes ?? 0) !== 1) return json({ error: "invalid_code" }, 400, origin);
  const existing = await env.DB.prepare("SELECT id FROM accounts WHERE email = ?").bind(email).first<{ id: string }>();
  const accountId = existing?.id ?? crypto.randomUUID();
  if (!existing) {
    await env.DB.prepare(
      "INSERT INTO accounts (id, email, plan, created_at, updated_at) VALUES (?, ?, 'free', ?, ?)",
    ).bind(accountId, email, now, now).run();
  }
  const token = randomToken(32);
  const tokenHash = await hashSecret(token, pepper(env));
  await env.DB.prepare(
    "INSERT INTO sessions (token_hash, account_id, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?)",
  ).bind(tokenHash, accountId, now, now + SESSION_TTL_SECONDS, now).run();
  const account = await accountById(env.DB, accountId);
  if (!account) return json({ error: "server_error" }, 500, origin);
  return json({ session_token: token, expires_at: now + SESSION_TTL_SECONDS, me: await mePayload(env.DB, account, now) }, 200, origin);
}

async function authenticate(request: Request, env: Env, now: number): Promise<SessionContext | null> {
  const token = bearerToken(request);
  if (!token) return null;
  const tokenHash = await hashSecret(token, pepper(env));
  const row = await env.DB.prepare(
    `SELECT a.id, a.email, a.plan, a.member_until, a.membership_verified_at,
            a.membership_event_at, a.membership_event_id, a.paddle_customer_id, s.expires_at, s.revoked_at
       FROM sessions s JOIN accounts a ON a.id = s.account_id
      WHERE s.token_hash = ? LIMIT 1`,
  ).bind(tokenHash).first<AccountRow & { expires_at: number; revoked_at: number | null }>();
  if (!row || row.revoked_at !== null || row.expires_at <= now) return null;
  const nextExpiry = now + SESSION_TTL_SECONDS;
  await env.DB.prepare("UPDATE sessions SET expires_at = ?, last_seen_at = ? WHERE token_hash = ?")
    .bind(nextExpiry, now, tokenHash).run();
  return { account: row, tokenHash };
}

async function requireSession(request: Request, env: Env, now: number, origin: string): Promise<SessionContext | Response> {
  try {
    const session = await authenticate(request, env, now);
    return session ?? json({ error: "unauthorized" }, 401, origin);
  } catch (error) {
    if (String(error).includes("SESSION_PEPPER")) return json({ error: "server_error" }, 500, origin);
    throw error;
  }
}

async function logout(request: Request, env: Env, now: number, origin: string): Promise<Response> {
  const session = await requireSession(request, env, now, origin);
  if (session instanceof Response) return session;
  await env.DB.prepare("UPDATE sessions SET revoked_at = ? WHERE token_hash = ?").bind(now, session.tokenHash).run();
  return json({ ok: true }, 200, origin);
}

async function me(request: Request, env: Env, now: number, origin: string): Promise<Response> {
  const session = await requireSession(request, env, now, origin);
  if (session instanceof Response) return session;
  const account = await accountById(env.DB, session.account.id);
  if (!account) return json({ error: "unauthorized" }, 401, origin);
  return json(await mePayload(env.DB, account, now), 200, origin);
}

async function accountById(db: D1Database, accountId: string): Promise<AccountRow | null> {
  return db.prepare(
    "SELECT id, email, plan, member_until, membership_verified_at, membership_event_at, membership_event_id, paddle_customer_id FROM accounts WHERE id = ?",
  ).bind(accountId).first<AccountRow>();
}

function membershipIsActive(account: AccountRow, now: number): boolean {
  if (account.plan !== "member") return false;
  if (!account.member_until) return false;
  const end = Date.parse(account.member_until);
  return Number.isFinite(end) && Math.floor(end / 1000) > now;
}

async function mePayload(db: D1Database, account: AccountRow, now: number): Promise<Record<string, unknown>> {
  const day = serverDay(now);
  const usage = await db.prepare("SELECT used FROM usage_daily WHERE account_id = ? AND server_day = ?")
    .bind(account.id, day).first<{ used: number }>();
  const member = membershipIsActive(account, now);
  const used = usage?.used ?? 0;
  return {
    account_id: account.id,
    email: account.email,
    plan: member ? "member" : "free",
    member_until: account.member_until,
    membership_verified_at: account.membership_verified_at,
    today_used: member ? 0 : used,
    today_limit: member ? null : FREE_DAILY_LIMIT,
    today_remaining: member ? null : Math.max(0, FREE_DAILY_LIMIT - used),
    server_day: day,
  };
}

async function consume(request: Request, env: Env, now: number, origin: string): Promise<Response> {
  const session = await requireSession(request, env, now, origin);
  if (session instanceof Response) return session;
  const body = await readJson(request);
  const captureId = typeof body?.capture_id === "string" ? body.capture_id.trim() : "";
  if (!captureId || captureId.length > 200) return json({ error: "invalid_capture_id" }, 400, origin);
  const account = (await accountById(env.DB, session.account.id)) ?? session.account;
  if (membershipIsActive(account, now)) {
    return json({ ok: true, charged: false, acknowledged_capture_ids: [captureId], me: await mePayload(env.DB, account, now) }, 200, origin);
  }
  const day = serverDay(now);
  const prior = await env.DB.prepare("SELECT capture_id FROM usage_events WHERE account_id = ? AND capture_id = ?")
    .bind(account.id, captureId).first<{ capture_id: string }>();
  if (prior) {
    return json({ ok: true, charged: false, duplicate: true, acknowledged_capture_ids: [captureId], me: await mePayload(env.DB, account, now) }, 200, origin);
  }
  const marker = randomToken(12);
  const results = await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO usage_daily (account_id, server_day, used) VALUES (?, ?, 0)").bind(account.id, day),
    env.DB.prepare(
      `INSERT INTO usage_events (account_id, capture_id, server_day, marker, recorded_at)
       SELECT ?, ?, ?, ?, ?
        WHERE NOT EXISTS (SELECT 1 FROM usage_events WHERE account_id = ? AND capture_id = ?)
          AND (SELECT used FROM usage_daily WHERE account_id = ? AND server_day = ?) < ?`,
    ).bind(account.id, captureId, day, marker, now, account.id, captureId, account.id, day, FREE_DAILY_LIMIT),
    env.DB.prepare(
      `UPDATE usage_daily SET used = used + 1
        WHERE account_id = ? AND server_day = ? AND used < ?
          AND EXISTS (SELECT 1 FROM usage_events WHERE account_id = ? AND capture_id = ? AND marker = ?)`,
    ).bind(account.id, day, FREE_DAILY_LIMIT, account.id, captureId, marker),
  ]);
  const updated = results[2]?.meta.changes ?? 0;
  if (updated !== 1) {
    const duplicate = await env.DB.prepare("SELECT capture_id FROM usage_events WHERE account_id = ? AND capture_id = ?")
      .bind(account.id, captureId).first<{ capture_id: string }>();
    if (duplicate) {
      return json({ ok: true, charged: false, duplicate: true, acknowledged_capture_ids: [captureId], me: await mePayload(env.DB, account, now) }, 200, origin);
    }
    return json({ error: "daily_limit_reached", message: "今天的 5 次用完了，明天 0 点恢复，或升级会员无限次" }, 429, origin);
  }
  return json({ ok: true, charged: true, acknowledged_capture_ids: [captureId], me: await mePayload(env.DB, account, now) }, 200, origin);
}

async function reconcile(request: Request, env: Env, now: number, origin: string): Promise<Response> {
  const session = await requireSession(request, env, now, origin);
  if (session instanceof Response) return session;
  const body = await readJson(request);
  const events = Array.isArray(body?.events) ? body.events : [];
  const acknowledgedCaptureIDs: string[] = [];
  for (const value of events.slice(0, 100)) {
    const event = asRecord(value);
    const captureId = stringValue(event.capture_id).trim();
    const capturedAt = capturedAtSeconds(event.at);
    if (!captureId || captureId.length > 200 || capturedAt === null) continue;
    const capturedAtISO = new Date(capturedAt * 1000).toISOString();
    const day = serverDay(capturedAt);
    const marker = randomToken(12);
    const results = await env.DB.batch([
      env.DB.prepare(
        "INSERT OR IGNORE INTO reconcile_events (account_id, capture_id, captured_at, received_at) VALUES (?, ?, ?, ?)",
      ).bind(session.account.id, captureId, capturedAtISO, now),
      env.DB.prepare("INSERT OR IGNORE INTO usage_daily (account_id, server_day, used) VALUES (?, ?, 0)")
        .bind(session.account.id, day),
      env.DB.prepare(
        `INSERT OR IGNORE INTO usage_events (account_id, capture_id, server_day, marker, recorded_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).bind(session.account.id, captureId, day, marker, capturedAt),
      env.DB.prepare(
        `UPDATE usage_daily SET used = used + 1
           WHERE account_id = ? AND server_day = ?
             AND EXISTS (SELECT 1 FROM usage_events WHERE account_id = ? AND capture_id = ? AND marker = ?)`,
      ).bind(session.account.id, day, session.account.id, captureId, marker),
    ]);
    const inserted = results[2]?.meta.changes ?? 0;
    const alreadyKnown = await env.DB.prepare("SELECT capture_id FROM usage_events WHERE account_id = ? AND capture_id = ?")
      .bind(session.account.id, captureId).first<{ capture_id: string }>();
    if (inserted === 1 || alreadyKnown) acknowledgedCaptureIDs.push(captureId);
  }
  const account = (await accountById(env.DB, session.account.id)) ?? session.account;
  return json({ ok: true, acknowledged_capture_ids: [...new Set(acknowledgedCaptureIDs)], me: await mePayload(env.DB, account, now) }, 200, origin);
}

async function checkout(request: Request, env: Env, now: number, origin: string): Promise<Response> {
  const session = await requireSession(request, env, now, origin);
  if (session instanceof Response) return session;
  const body = await readJson(request);
  const plan = body?.plan === "yearly" ? "yearly" : body?.plan === "monthly" ? "monthly" : null;
  if (!plan) return json({ error: "invalid_plan" }, 400, origin);
  const priceId = plan === "monthly" ? env.PADDLE_MONTHLY_PRICE_ID : env.PADDLE_YEARLY_PRICE_ID;
  if (!priceId) return json({ error: "checkout_unavailable" }, 503, origin);
  const ticket = randomToken(24);
  const ticketHash = await hashSecret(ticket, pepper(env));
  const customData = JSON.stringify({ account_id: session.account.id });
  await env.DB.prepare(
    "INSERT INTO checkout_tickets (ticket_hash, account_id, price_id, plan, custom_data, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).bind(ticketHash, session.account.id, priceId, plan, customData, now + CHECKOUT_TTL_SECONDS, now).run();
  return json({
    ticket,
    price_id: priceId,
    plan,
    custom_data: { account_id: session.account.id },
    checkout_url: `https://scroll.mymomentsmaker.com/pricing?checkout=${encodeURIComponent(ticket)}`,
    expires_at: now + CHECKOUT_TTL_SECONDS,
  }, 200, origin);
}

async function redeemCheckout(request: Request, env: Env, now: number, origin: string): Promise<Response> {
  const body = await readJson(request);
  const ticket = stringValue(body?.ticket).trim();
  if (!ticket) return json({ error: "invalid_ticket" }, 400, origin);
  const ticketHash = await hashSecret(ticket, pepper(env));
  const row = await env.DB.prepare(
    "SELECT ticket_hash, price_id, plan, custom_data, expires_at FROM checkout_tickets WHERE ticket_hash = ? AND used_at IS NULL",
  ).bind(ticketHash).first<{ ticket_hash: string; price_id: string; plan: BillingPlan; custom_data: string; expires_at: number }>();
  if (!row || row.expires_at <= now) return json({ error: "checkout_ticket_invalid" }, 410, origin);
  const source = stringValue(body?.source).trim().slice(0, 120) || request.headers.get("Origin")?.slice(0, 120) || "checkout-redeem";
  const result = await env.DB.prepare(
    "UPDATE checkout_tickets SET used_at = ?, redeemed_source = ? WHERE ticket_hash = ? AND used_at IS NULL AND expires_at > ?",
  ).bind(now, source, ticketHash, now).run();
  if ((result.meta.changes ?? 0) !== 1) return json({ error: "checkout_ticket_invalid" }, 410, origin);
  let customData: unknown;
  try { customData = JSON.parse(row.custom_data); } catch { customData = {}; }
  return json({ price_id: row.price_id, plan: row.plan, custom_data: customData }, 200, origin);
}

async function portal(request: Request, env: Env, now: number, origin: string, services: WorkerServices): Promise<Response> {
  const session = await requireSession(request, env, now, origin);
  if (session instanceof Response) return session;
  const subscription = await env.DB.prepare(
    `SELECT paddle_customer_id FROM subscriptions
      WHERE account_id = ? AND source = 'paddle' AND paddle_customer_id IS NOT NULL
      ORDER BY occurred_at DESC LIMIT 1`,
  ).bind(session.account.id).first<{ paddle_customer_id: string }>();
  const customerId = subscription?.paddle_customer_id ?? session.account.paddle_customer_id;
  if (!customerId) return json({ error: "subscription_not_found" }, 409, origin);
  const client = services.paddleClient ?? new FetchPaddleClient(env.PADDLE_API_KEY || "", env.PADDLE_API_BASE || "https://api.paddle.com");
  try {
    return json({ url: await client.createPortal(customerId) }, 200, origin);
  } catch (error) {
    console.error(JSON.stringify({ kind: "portal_failed", error: String(error) }));
    return json({ error: "billing_unavailable" }, 502, origin);
  }
}

async function paddleWebhook(request: Request, env: Env, now: number, origin: string, services: WorkerServices): Promise<Response> {
  const raw = new Uint8Array(await request.arrayBuffer());
  if (!(await verifyPaddleSignature(request.headers.get("Paddle-Signature"), raw, env.PADDLE_WEBHOOK_SECRET || "", now))) {
    return json({ error: "unauthorized" }, 401, origin);
  }
  let event: Record<string, unknown>;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(raw)) as unknown;
    event = asRecord(parsed);
  } catch {
    return json({ ok: true }, 200, origin);
  }
  const id = await eventId(event, raw);
  const occurred = occurredAtSeconds(event.occurred_at, now);
  const eventType = stringValue(event.event_type);
  const existing = await env.DB.prepare("SELECT event_id FROM webhook_events WHERE event_id = ?").bind(id).first<{ event_id: string }>();
  if (existing) return json({ ok: true, duplicate: true }, 200, origin);
  const data = asRecord(event.data);
  if (SUPPORTED_PADDLE_EVENTS.has(eventType)) {
    const applied = await applyPaddleMembership(id, eventType, data, occurred, now, env, services);
    if (!applied) return json({ error: "webhook_retry" }, 503, origin);
  }
  const inserted = await env.DB.prepare(
    "INSERT OR IGNORE INTO webhook_events (event_id, event_type, occurred_at, received_at) VALUES (?, ?, ?, ?)",
  ).bind(id, eventType, occurred, now).run();
  if ((inserted.meta.changes ?? 0) !== 1) return json({ ok: true, duplicate: true }, 200, origin);
  return json({ ok: true }, 200, origin);
}

async function applyPaddleMembership(
  eventID: string,
  eventType: string,
  data: Record<string, unknown>,
  occurred: number,
  now: number,
  env: Env,
  services: WorkerServices,
): Promise<boolean> {
  const priceId = firstPriceId(data);
  const plan = planForPrice(env, priceId);
  if (!plan) {
    await logWebhook(env.DB, eventID, "unknown_price", JSON.stringify({ eventType, priceId }), now);
    return true;
  }
  const subscriptionId = stringValue(data.subscription_id) || stringValue(data.id) || `transaction:${stringValue(data.id)}`;
  const deleted = await env.DB.prepare("SELECT subscription_id FROM deleted_paddle_subscriptions WHERE subscription_id = ?")
    .bind(subscriptionId).first<{ subscription_id: string }>();
  if (deleted) {
    await logWebhook(env.DB, eventID, "deleted_subscription", JSON.stringify({ eventType, subscriptionId }), now);
    return true;
  }
  const existingSubscription = await env.DB.prepare(
    `SELECT id, account_id, paddle_customer_id, status, current_period_ends_at, occurred_at, event_id
       FROM subscriptions WHERE id = ? AND source = 'paddle'`,
  ).bind(subscriptionId).first<SubscriptionRow>();
  const customerId = customerIdOf(data);
  let email = emailOf(data);
  if (!email && customerId) {
    const client = services.paddleClient ?? new FetchPaddleClient(env.PADDLE_API_KEY || "", env.PADDLE_API_BASE || "https://api.paddle.com");
    try { email = await client.getCustomerEmail(customerId); } catch (error) {
      await logWebhook(env.DB, eventID, "customer_lookup_failed", JSON.stringify({ error: String(error) }), now);
    }
  }
  const verifiedCustomAccountId = await verifiedCheckoutAccountId(env.DB, customAccountId(data), priceId ?? "");
  const account = await findAccount(env.DB, subscriptionId, existingSubscription?.account_id ?? null,
                                    verifiedCustomAccountId, email, customerId);
  if (!account) {
    await logWebhook(env.DB, eventID, "account_not_found", JSON.stringify({ eventType, email, subscriptionId }), now);
    return false;
  }
  const endsAt = periodEndsAt(data);
  if (!endsAt) {
    await logWebhook(env.DB, eventID, "missing_billing_period", JSON.stringify({ eventType }), now);
    return false;
  }
  const endSeconds = Math.floor(Date.parse(endsAt) / 1000);
  if (!Number.isFinite(endSeconds)) {
    await logWebhook(env.DB, eventID, "invalid_billing_period", JSON.stringify({ eventType, endsAt }), now);
    return false;
  }
  const sameSubscription = existingSubscription?.id === subscriptionId;
  const endingEvent = eventType === "subscription.canceled" || eventType === "subscription.paused"
    || eventType === "subscription.past_due" || endSeconds <= now;
  const priorEndSeconds = account.member_until ? Math.floor(Date.parse(account.member_until) / 1000) : 0;
  const effectiveEndSeconds = endingEvent && sameSubscription ? endSeconds : Math.max(priorEndSeconds, endSeconds);
  const effectiveEndsAt = effectiveEndSeconds === endSeconds ? endsAt : new Date(effectiveEndSeconds * 1000).toISOString();
  const member = effectiveEndSeconds > now;
  const isTransactionEvent = eventType.startsWith("transaction.");
  const status = isTransactionEvent
    ? existingSubscription?.status ?? "active"
    : stringValue(data.status)
      || (eventType.startsWith("subscription.") ? eventType.slice("subscription.".length) : "")
      || "completed";
  const customer = customerId ?? account.paddle_customer_id;
  const accountCustomer = customerId && (!account.paddle_customer_id || verifiedCustomAccountId === account.id)
    ? customerId
    : null;
  const statusUpdate = isTransactionEvent ? "status = subscriptions.status" : "status = excluded.status";
  const accountUpdate = await env.DB.prepare(
    `UPDATE accounts
        SET plan = ?, member_until = ?, membership_verified_at = ?, membership_event_at = ?, membership_event_id = ?,
            paddle_customer_id = COALESCE(?, paddle_customer_id), updated_at = ?
      WHERE id = ? AND (
        membership_event_at IS NULL OR membership_event_at < ?
        OR (membership_event_at = ? AND COALESCE(membership_event_id, '') < ?)
      )`,
  ).bind(member ? "member" : "free", effectiveEndsAt, now, occurred, eventID, accountCustomer, now,
    account.id, occurred, occurred, eventID).run();
  await env.DB.prepare(
    `INSERT INTO subscriptions
      (id, account_id, source, original_transaction_id, paddle_customer_id, price_id, status,
       current_period_ends_at, occurred_at, updated_at, event_id)
     VALUES (?, ?, 'paddle', NULL, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       account_id = excluded.account_id,
       paddle_customer_id = excluded.paddle_customer_id,
       price_id = excluded.price_id,
       ${statusUpdate},
       current_period_ends_at = excluded.current_period_ends_at,
       occurred_at = excluded.occurred_at,
       updated_at = excluded.updated_at,
       event_id = excluded.event_id
     WHERE excluded.occurred_at > subscriptions.occurred_at
        OR (excluded.occurred_at = subscriptions.occurred_at
            AND excluded.event_id > COALESCE(subscriptions.event_id, ''))`,
  ).bind(subscriptionId, account.id, customer, priceId, status, endsAt, occurred, now, eventID).run();
  return true;
}

async function verifiedCheckoutAccountId(
  db: D1Database,
  customAccountID: string | null,
  priceId: string,
): Promise<string | null> {
  if (!customAccountID) return null;
  const ticket = await db.prepare(
    `SELECT account_id FROM checkout_tickets
      WHERE account_id = ? AND price_id = ? AND used_at IS NOT NULL AND redeemed_source IS NOT NULL
      ORDER BY used_at DESC LIMIT 1`,
  ).bind(customAccountID, priceId).first<{ account_id: string }>();
  return ticket ? customAccountID : null;
}

async function findAccount(
  db: D1Database,
  subscriptionId: string,
  subscriptionAccountID: string | null,
  verifiedCustomAccountID: string | null,
  email: string | null,
  customerId: string | null,
): Promise<AccountRow | null> {
  if (subscriptionAccountID) {
    const bySubscription = await accountById(db, subscriptionAccountID);
    if (bySubscription) return bySubscription;
  }
  if (verifiedCustomAccountID) {
    const byTicket = await accountById(db, verifiedCustomAccountID);
    if (byTicket) return byTicket;
  }
  if (!email) return null;
  const byEmail = await db.prepare(
    "SELECT id, email, plan, member_until, membership_verified_at, membership_event_at, membership_event_id, paddle_customer_id FROM accounts WHERE email = ?",
  ).bind(email).first<AccountRow>();
  if (!byEmail) return null;
  if (byEmail.paddle_customer_id && byEmail.paddle_customer_id !== customerId) return null;
  const bound = await db.prepare(
    `SELECT paddle_customer_id FROM subscriptions
      WHERE account_id = ? AND source = 'paddle' AND id <> ? AND paddle_customer_id IS NOT NULL
      ORDER BY occurred_at DESC LIMIT 1`,
  ).bind(byEmail.id, subscriptionId).first<{ paddle_customer_id: string }>();
  if (bound && bound.paddle_customer_id !== customerId) return null;
  return byEmail;
}

async function logWebhook(db: D1Database, eventIdValue: string, kind: string, detail: string, now: number): Promise<void> {
  await db.prepare("INSERT INTO webhook_logs (id, event_id, kind, detail, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), eventIdValue || null, kind, detail, now).run();
  console.warn(JSON.stringify({ kind, event_id: eventIdValue || undefined, detail }));
}

async function deleteAccount(request: Request, env: Env, now: number, origin: string, services: WorkerServices): Promise<Response> {
  const session = await requireSession(request, env, now, origin);
  if (session instanceof Response) return session;
  const subscriptions = await env.DB.prepare(
    `SELECT id, status, current_period_ends_at FROM subscriptions
      WHERE account_id = ? AND source = 'paddle'`,
  ).bind(session.account.id).all<{ id: string; status: string; current_period_ends_at: string | null }>();
  const client = services.paddleClient ?? new FetchPaddleClient(env.PADDLE_API_KEY || "", env.PADDLE_API_BASE || "https://api.paddle.com");
  for (const subscription of subscriptions.results) {
    const end = subscription.current_period_ends_at ? Date.parse(subscription.current_period_ends_at) / 1000 : 0;
    if (subscription.status !== "canceled" && end > now) {
      try { await client.cancelSubscription(subscription.id); } catch (error) {
        console.error(JSON.stringify({ kind: "account_delete_cancel_failed", error: String(error) }));
        return json({ error: "subscription_cancel_failed" }, 502, origin);
      }
    }
  }
  const tombstones = subscriptions.results.map((subscription) => env.DB.prepare(
    `INSERT OR REPLACE INTO deleted_paddle_subscriptions (subscription_id, account_id, email, deleted_at)
     VALUES (?, ?, ?, ?)`,
  ).bind(subscription.id, session.account.id, session.account.email, now));
  await env.DB.batch([
    ...tombstones,
    env.DB.prepare("DELETE FROM reconcile_events WHERE account_id = ?").bind(session.account.id),
    env.DB.prepare("DELETE FROM usage_events WHERE account_id = ?").bind(session.account.id),
    env.DB.prepare("DELETE FROM usage_daily WHERE account_id = ?").bind(session.account.id),
    env.DB.prepare("DELETE FROM checkout_tickets WHERE account_id = ?").bind(session.account.id),
    env.DB.prepare("DELETE FROM auth_codes WHERE email = ?").bind(session.account.email),
    env.DB.prepare("DELETE FROM subscriptions WHERE account_id = ?").bind(session.account.id),
    env.DB.prepare("DELETE FROM sessions WHERE account_id = ?").bind(session.account.id),
    env.DB.prepare("DELETE FROM accounts WHERE id = ?").bind(session.account.id),
  ]);
  return json({ ok: true }, 200, origin);
}
