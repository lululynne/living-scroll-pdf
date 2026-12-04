import { CloudflareEmailSender, type EmailSender } from "./email";
import {
  bearerToken,
  clientIp,
  hashSecret,
  isEmail,
  normalizeEmail,
  randomCode,
  randomToken,
  redactSecrets,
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
import {
  APPLE_ROOT_CA_G3_DER,
  AppleVerifyError,
  verifyAppleSignedPayload,
  type AppleVerifyOptions,
} from "./apple";
import { LogCloudNotifier, handleCloud, runCloudMaintenance, type CloudNotifier, type MaintenanceResult } from "./cloud";
import {
  accountDeleting,
  accountPrefixEmpty,
  chunks,
  cloudRowDeletes,
  purgeAccountObjects,
  releasePurgeClaim,
  releasePurgeClaimStatement,
  type MembershipSnapshot,
} from "./cloud-common";
import { PUBLIC_HEADERS, handleMcp, handleShareDoor } from "./share";

const FREE_DAILY_LIMIT = 5;
const APPLE_BODY_LIMIT_BYTES = 1024 * 1024;
const MAX_APPLE_DATE_MILLIS = 8_640_000_000_000_000;
const APPLE_IOS_MEMBER_PRODUCTS = new Set([
  "io.github.lululynne.livingscrollpdf.ios.member.monthly",
  "io.github.lululynne.livingscrollpdf.ios.member.yearly",
]);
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
  "subscription.trialing",
  "subscription.canceled",
  "subscription.past_due",
  "subscription.paused",
]);

export type Clock = () => number;

export type WorkerServices = {
  emailSender?: EmailSender;
  paddleClient?: PaddleClient;
  // Tests inject a generated root here. The production fetch handler never sets it.
  appleRootDer?: Uint8Array;
  cloudNotifier?: CloudNotifier;
};

const ACCOUNT_COLUMNS =
  "id, email, plan, member_until, membership_verified_at, membership_event_at, membership_event_id, paddle_customer_id, apple_account_token";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type AccountRow = {
  id: string;
  email: string;
  plan: "free" | "member";
  member_until: string | null;
  membership_verified_at: number | null;
  membership_event_at: number | null;
  membership_event_id: string | null;
  paddle_customer_id: string | null;
  apple_account_token: string | null;
};

type EntitlementRow = {
  account_id: string;
  platform: string;
  environment: string | null;
  source: string | null;
  plan: "free" | "member";
  member_until: string | null;
  will_renew: number | null;
  original_transaction_id: string | null;
  event_at: number | null;
  event_id: string | null;
};

type SubscriptionRow = {
  id: string;
  account_id: string;
  paddle_customer_id: string | null;
  status: string;
  current_period_ends_at: string | null;
  occurred_at: number;
  event_id: string | null;
  attribution: "hard" | "inferred";
  price_id: string | null;
  updated_at: number;
};

type SessionContext = {
  account: AccountRow;
  tokenHash: string;
};

type RequestBody = Record<string, unknown>;

export default {
  // Production trusts only the embedded Apple Root CA - G3. Do not pass appleRootDer.
  async fetch(request: Request, env: Env): Promise<Response> {
    return handleRequest(request, env);
  },
  // Cron Trigger: cloud lapse reminders and cleanup after the grace period.
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runScheduled(env, Math.floor(controller.scheduledTime / 1000)).then(() => undefined));
  },
} satisfies ExportedHandler<Env>;

export async function runScheduled(env: Env, now: number, services: WorkerServices = {}): Promise<MaintenanceResult> {
  return runCloudMaintenance(
    env,
    now,
    (db, accountIds) => cloudMembershipMany(db, accountIds, now),
    services.cloudNotifier ?? new LogCloudNotifier(),
    {
      olderThan: now - DELETION_RESUME_AFTER_SECONDS,
      resume: (db, bucket, accountId, at) => resumeAccountDeletion(db, bucket, accountId, at, paddleClientFor(env, services)),
    },
    (db, at) => cancelUnconfirmedTombstones(db, paddleClientFor(env, services), at),
  );
}

export async function handleRequest(
  request: Request,
  env: Env,
  clock: Clock = () => Math.floor(Date.now() / 1000),
  services: WorkerServices = {},
): Promise<Response> {
  const now = clock();
  const origin = env.WEB_ORIGIN || DEFAULT_WEB_ORIGIN;
  if (request.method === "OPTIONS") {
    // Share doors and MCP are read-only and keyed by the share secret, so any origin may call them without credentials.
    const publicPath = new URL(request.url).pathname;
    if (publicPath.startsWith("/s/") || publicPath === "/mcp") return new Response(null, { status: 204, headers: PUBLIC_HEADERS });
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }
  try {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path.startsWith("/cloud/")) {
      const cloud = await handleCloud(request, url, {
        env,
        now,
        pepper: pepper(env),
        corsHeaders: corsHeaders(origin),
        json: (body, status) => json(body, status, origin),
        session: async (incoming) => {
          const session = await requireSession(incoming, env, now, origin);
          return session instanceof Response ? session : { accountId: session.account.id };
        },
        membership: (accountId) => cloudMembership(env.DB, accountId, now),
      });
      if (cloud) return cloud;
    }
    if (path.startsWith("/s/") || path === "/mcp") {
      const host = { env, now, pepper: pepper(env), membership: (accountId: string) => cloudMembership(env.DB, accountId, now) };
      return await (path === "/mcp" ? handleMcp(request, host) : handleShareDoor(request, url, host));
    }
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
    if (request.method === "POST" && path === "/apple/transactions") return appleTransaction(request, env, now, origin, services);
    if (request.method === "POST" && path === "/apple/notifications") return appleNotification(request, env, now, origin, services);
    if (request.method === "DELETE" && path === "/account") return deleteAccount(request, env, now, origin, services);
    return json({ error: "not_found" }, 404, origin);
  } catch (error) {
    console.error(redactSecrets(JSON.stringify({ kind: "unhandled", error: String(error) })));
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

function declaredBodyTooLarge(request: Request): boolean {
  const declared = request.headers.get("content-length");
  if (declared === null || declared.trim() === "") return false;
  const length = Number(declared);
  return !Number.isFinite(length) || length < 0 || length > APPLE_BODY_LIMIT_BYTES;
}

async function readAppleJson(request: Request): Promise<RequestBody | null | "too_large"> {
  if (declaredBodyTooLarge(request)) return "too_large";
  if (!request.body) return null;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > APPLE_BODY_LIMIT_BYTES) {
        try { await reader.cancel(); } catch { /* the oversized body is discarded */ }
        return "too_large";
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } catch (error) {
    try { await reader.cancel(); } catch { /* already failing */ }
    throw error;
  }
  if (total === 0) return null;
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    const value = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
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
    await env.DB.prepare(
      `INSERT INTO entitlements (
         account_id, platform, environment, source, plan, member_until, will_renew,
         original_transaction_id, event_at, event_id, updated_at
       ) VALUES (?, 'desktop', '', NULL, 'free', NULL, NULL, NULL, NULL, NULL, ?)`,
    ).bind(accountId, now).run();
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
            a.membership_event_at, a.membership_event_id, a.paddle_customer_id, a.apple_account_token,
            s.expires_at, s.revoked_at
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
  await releasePurgeClaimIfActive(env.DB, account.id, now);
  return json(await mePayload(env.DB, account, now, iosViewEnvironment(request)), 200, origin);
}

/** /me saw the account active again: a pending cron purge claim must not go ahead. */
async function releasePurgeClaimIfActive(db: D1Database, accountId: string, now: number): Promise<void> {
  const claim = await db.prepare("SELECT purge_claimed_at FROM cloud_accounts WHERE account_id = ? AND purge_claimed_at IS NOT NULL")
    .bind(accountId).first<{ purge_claimed_at: number }>();
  if (!claim) return;
  if ((await cloudMembership(db, accountId, now))?.active) await releasePurgeClaim(db, accountId);
}

async function accountById(db: D1Database, accountId: string): Promise<AccountRow | null> {
  return db.prepare(`SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE id = ?`).bind(accountId).first<AccountRow>();
}

function membershipIsActive(account: AccountRow, now: number): boolean {
  if (account.plan !== "member") return false;
  if (!account.member_until) return false;
  const end = Date.parse(account.member_until);
  return Number.isFinite(end) && Math.floor(end / 1000) > now;
}

/**
 * Cloud membership uses the same rules as /me: desktop via membershipIsActive
 * (Paddle) and iOS via iosIsActive (Apple). Both Apple environments count, as
 * in DELETE /account. endsAt is the latest member_until on any platform and
 * starts the 30 day read-only grace once nothing is active.
 */
async function cloudMembership(db: D1Database, accountId: string, now: number): Promise<MembershipSnapshot | null> {
  return (await cloudMembershipMany(db, [accountId], now)).get(accountId) ?? null;
}

/** cloudMembership for many accounts: two queries per 50 accounts. */
async function cloudMembershipMany(db: D1Database, accountIds: string[], now: number): Promise<Map<string, MembershipSnapshot | null>> {
  const result = new Map<string, MembershipSnapshot | null>();
  for (const part of chunks([...new Set(accountIds)], 50)) {
    const placeholders = part.map(() => "?").join(", ");
    const accounts = await db.prepare(`SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE id IN (${placeholders})`)
      .bind(...part).all<AccountRow>();
    const ios = await db.prepare(
      `SELECT account_id, plan, member_until FROM entitlements WHERE platform = 'ios' AND account_id IN (${placeholders})`,
    ).bind(...part).all<{ account_id: string; plan: string; member_until: string | null }>();
    for (const id of part) result.set(id, null);
    for (const account of accounts.results) {
      const rows = ios.results.filter((row) => row.account_id === account.id);
      const active = membershipIsActive(account, now) || rows.some((row) => iosIsActive(row, now));
      const ends = [untilSeconds(account.member_until), ...rows.map((row) => untilSeconds(row.member_until))]
        .filter((value): value is number => value !== null);
      result.set(account.id, { email: account.email, active, endsAt: ends.length > 0 ? Math.max(...ends) : null });
    }
  }
  return result;
}

async function mePayload(
  db: D1Database,
  account: AccountRow,
  now: number,
  iosEnvironment: "Sandbox" | "Production" = "Production",
): Promise<Record<string, unknown>> {
  const day = serverDay(now);
  const usage = await db.prepare("SELECT used FROM usage_daily WHERE account_id = ? AND server_day = ?")
    .bind(account.id, day).first<{ used: number }>();
  const member = membershipIsActive(account, now);
  const used = usage?.used ?? 0;
  const appleAccountToken = await appleAccountTokenForMe(db, account);
  const payload: Record<string, unknown> = {
    account_id: account.id,
    email: account.email,
    plan: member ? "member" : "free",
    member_until: account.member_until,
    membership_verified_at: account.membership_verified_at,
    today_used: member ? 0 : used,
    today_limit: member ? null : FREE_DAILY_LIMIT,
    today_remaining: member ? null : Math.max(0, FREE_DAILY_LIMIT - used),
    server_day: day,
    platforms: await platformPayload(db, account, now, iosEnvironment),
  };
  if (appleAccountToken) payload.apple_account_token = appleAccountToken;
  return payload;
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
  if (await accountDeleting(env.DB, session.account.id)) return json({ error: "account_deleting" }, 409, origin);
  const body = await readJson(request);
  const plan = body?.plan === "yearly" ? "yearly" : body?.plan === "monthly" ? "monthly" : null;
  if (!plan) return json({ error: "invalid_plan" }, 400, origin);
  const priceId = plan === "monthly" ? env.PADDLE_MONTHLY_PRICE_ID : env.PADDLE_YEARLY_PRICE_ID;
  if (!priceId) return json({ error: "checkout_unavailable" }, 503, origin);
  const ticket = randomToken(24);
  const ticketHash = await hashSecret(ticket, pepper(env));
  const customData = JSON.stringify({ account_id: session.account.id });
  // The deleting check is part of the insert, so a deletion mark written after the check above still stops it.
  const issued = await env.DB.prepare(
    `INSERT INTO checkout_tickets (ticket_hash, account_id, price_id, plan, custom_data, expires_at, created_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 WHERE NOT ${accountDeletingSql("?2")}`,
  ).bind(ticketHash, session.account.id, priceId, plan, customData, now + CHECKOUT_TTL_SECONDS, now).run();
  if ((issued.meta.changes ?? 0) !== 1) return json({ error: "account_deleting" }, 409, origin);
  return json({
    ticket,
    price_id: priceId,
    plan,
    custom_data: { account_id: session.account.id },
    checkout_url: `https://scroll.mymomentsmaker.com/pricing?checkout=${encodeURIComponent(ticket)}`,
    expires_at: now + CHECKOUT_TTL_SECONDS,
  }, 200, origin);
}

/**
 * SQL that is true while the account in the given placeholder is being deleted.
 * Written into the checkout ticket statements, so the check and the write are one statement.
 */
function accountDeletingSql(placeholder: string): string {
  return `EXISTS (SELECT 1 FROM cloud_accounts WHERE account_id = ${placeholder} AND deleting_at IS NOT NULL)`;
}

async function redeemCheckout(request: Request, env: Env, now: number, origin: string): Promise<Response> {
  const body = await readJson(request);
  const ticket = stringValue(body?.ticket).trim();
  if (!ticket) return json({ error: "invalid_ticket" }, 400, origin);
  const ticketHash = await hashSecret(ticket, pepper(env));
  const row = await env.DB.prepare(
    "SELECT ticket_hash, account_id, price_id, plan, custom_data, expires_at FROM checkout_tickets WHERE ticket_hash = ? AND used_at IS NULL",
  ).bind(ticketHash).first<{ ticket_hash: string; account_id: string; price_id: string; plan: BillingPlan; custom_data: string; expires_at: number }>();
  if (!row || row.expires_at <= now) return json({ error: "checkout_ticket_invalid" }, 410, origin);
  if (await accountDeleting(env.DB, row.account_id)) return json({ error: "account_deleting" }, 409, origin);
  const source = stringValue(body?.source).trim().slice(0, 120) || request.headers.get("Origin")?.slice(0, 120) || "checkout-redeem";
  // Same here: the redeem is written only while the ticket's account is not deleting.
  const result = await env.DB.prepare(
    `UPDATE checkout_tickets SET used_at = ?1, redeemed_source = ?2
      WHERE ticket_hash = ?3 AND used_at IS NULL AND expires_at > ?1
        AND NOT ${accountDeletingSql("checkout_tickets.account_id")}`,
  ).bind(now, source, ticketHash).run();
  if ((result.meta.changes ?? 0) !== 1) {
    if (await accountDeleting(env.DB, row.account_id)) return json({ error: "account_deleting" }, 409, origin);
    return json({ error: "checkout_ticket_invalid" }, 410, origin);
  }
  let customData: unknown;
  try { customData = JSON.parse(row.custom_data); } catch { customData = {}; }
  return json({ price_id: row.price_id, plan: row.plan, custom_data: customData }, 200, origin);
}

async function portal(request: Request, env: Env, now: number, origin: string, services: WorkerServices): Promise<Response> {
  const session = await requireSession(request, env, now, origin);
  if (session instanceof Response) return session;
  // Only the customer id of a subscription proven to be this account's (hard)
  // and not in an open ownership conflict: anything else may open another
  // person's billing.
  const subscription = await env.DB.prepare(
    `SELECT paddle_customer_id FROM subscriptions
      WHERE account_id = ? AND source = 'paddle' AND attribution = 'hard' AND paddle_customer_id IS NOT NULL
        AND NOT ${openHardConflictSql("subscriptions.id")}
      ORDER BY occurred_at DESC LIMIT 1`,
  ).bind(session.account.id).first<{ paddle_customer_id: string }>();
  const customerId = subscription?.paddle_customer_id;
  if (!customerId) return json({ error: "subscription_not_found" }, 409, origin);
  const client = services.paddleClient ?? new FetchPaddleClient(env.PADDLE_API_KEY || "", env.PADDLE_API_BASE || "https://api.paddle.com");
  try {
    return json({ url: await client.createPortal(customerId) }, 200, origin);
  } catch (error) {
    console.error(JSON.stringify({ kind: "portal_failed", error: String(error) }));
    return json({ error: "billing_unavailable" }, 502, origin);
  }
}

/** A subscription id with a hard_conflict entry no person has resolved yet: frozen. */
function openHardConflictSql(subscriptionIdExpr: string): string {
  return `EXISTS (SELECT 1 FROM paddle_unattributed
                   WHERE subscription_id = ${subscriptionIdExpr}
                     AND COALESCE(reason, '') = 'hard_conflict' AND resolved_at IS NULL)`;
}

async function openHardConflict(db: D1Database, subscriptionId: string): Promise<boolean> {
  return (await db.prepare(`SELECT 1 AS open WHERE ${openHardConflictSql("?")}`).bind(subscriptionId).first()) !== null;
}

/**
 * Conditions on what a webhook read before it decided. They are checked
 * inside the write batch (see paddleWebhook); if any no longer holds, the
 * whole batch is rolled back and the event answers 503 for Paddle to resend.
 */
class WriteGuard {
  private readonly conditions: string[] = [];
  readonly values: unknown[] = [];
  /** sql uses anonymous `?` placeholders, bound in order from values. */
  add(sql: string, ...values: unknown[]): this {
    this.conditions.push(`(${sql})`);
    this.values.push(...values);
    return this;
  }
  sql(): string {
    return this.conditions.length ? this.conditions.join(" AND ") : "1";
  }
}

/**
 * retry: answers 503 and has written nothing. write: every statement goes into
 * one D1 batch with the event record, under the guard. done: a cancel path
 * that had to write around its call to Paddle (cancelForDeletingAccount,
 * cancelOrphanSubscription) and finished with 2xx.
 */
type PaddleOutcome =
  | { kind: "retry" }
  | { kind: "done" }
  | { kind: "write"; statements: D1PreparedStatement[]; guard: WriteGuard };

const STALE_GUARD = /NOT NULL constraint failed: webhook_events\.event_type/;
const DUPLICATE_EVENT = /UNIQUE constraint failed: webhook_events\.event_id/;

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
  const outcome: PaddleOutcome = SUPPORTED_PADDLE_EVENTS.has(eventType)
    ? await applyPaddleMembership(id, eventType, data, occurred, now, env, services)
    : { kind: "write", statements: [], guard: new WriteGuard() };
  if (outcome.kind === "retry") return json({ error: "webhook_retry" }, 503, origin);
  if (outcome.kind === "done") {
    const inserted = await env.DB.prepare(
      "INSERT OR IGNORE INTO webhook_events (event_id, event_type, occurred_at, received_at) VALUES (?, ?, ?, ?)",
    ).bind(id, eventType, occurred, now).run();
    if ((inserted.meta.changes ?? 0) !== 1) return json({ ok: true, duplicate: true }, 200, origin);
    return json({ ok: true }, 200, origin);
  }
  // The event record goes first. Its event_type is NULL (a NOT NULL failure)
  // when the guard no longer holds, and a D1 batch is one transaction, so a
  // stale decision writes nothing at all; a concurrent copy of the same event
  // fails on the primary key the same way.
  const record = env.DB.prepare(
    `INSERT INTO webhook_events (event_id, event_type, occurred_at, received_at)
     SELECT ?, CASE WHEN ${outcome.guard.sql()} THEN ? ELSE NULL END, ?, ?`,
  ).bind(id, ...outcome.guard.values, eventType, occurred, now);
  try {
    await env.DB.batch([record, ...outcome.statements]);
  } catch (error) {
    const message = String(error instanceof Error ? error.message : error);
    if (DUPLICATE_EVENT.test(message)) return json({ ok: true, duplicate: true }, 200, origin);
    if (STALE_GUARD.test(message)) {
      console.warn(JSON.stringify({ kind: "paddle_state_changed", event_id: id, detail: JSON.stringify({ eventType }) }));
      return json({ error: "webhook_retry" }, 503, origin);
    }
    throw error;
  }
  return json({ ok: true }, 200, origin);
}

/** A 503 branch: logged to the console only, nothing is written. */
function paddleRetry(eventID: string, kind: string, detail: Record<string, unknown>): PaddleOutcome {
  console.warn(JSON.stringify({ kind, event_id: eventID || undefined, detail: JSON.stringify(detail) }));
  return { kind: "retry" };
}

function cancelOutcome(ok: boolean): PaddleOutcome {
  return ok ? { kind: "done" } : { kind: "retry" };
}

/**
 * Decides what a Paddle event does, reading only; every write is returned as
 * one batch (or, on the cancel paths, made around the call to Paddle). Any
 * branch that answers 503 writes nothing.
 */
async function applyPaddleMembership(
  eventID: string,
  eventType: string,
  data: Record<string, unknown>,
  occurred: number,
  now: number,
  env: Env,
  services: WorkerServices,
): Promise<PaddleOutcome> {
  const db = env.DB;
  const statements: D1PreparedStatement[] = [];
  const guard = new WriteGuard();
  const write = (...more: D1PreparedStatement[]): PaddleOutcome => ({ kind: "write", statements: [...statements, ...more], guard });
  const priceId = firstPriceId(data);
  const subscriptionId = stringValue(data.subscription_id) || stringValue(data.id) || `transaction:${stringValue(data.id)}`;
  const frozen = await openHardConflict(db, subscriptionId);
  // Cancels come first, from what ties the subscription to a deleted account:
  // its tombstone. Email fallback and the price check only follow, so neither can hand an old subscription to a new
  // account registered with the same email.
  const deleted = await db.prepare(
    "SELECT account_id, cancel_confirmed_at FROM deleted_paddle_subscriptions WHERE subscription_id = ?",
  ).bind(subscriptionId).first<{ account_id: string; cancel_confirmed_at: number | null }>();
  if (deleted) {
    if (frozen) {
      // Ownership in open conflict: never canceled until a person resolves it.
      return write(logStatement(db, eventID, "hard_conflict_frozen", JSON.stringify({ eventType, subscriptionId }), now));
    }
    if (deleted.cancel_confirmed_at === null) {
      // The account is gone but Paddle never confirmed this cancel: try again.
      return cancelOutcome(await cancelOrphanSubscription(env, services, eventID, eventType, data, subscriptionId, deleted.account_id, now));
    }
    if (eventKeepsBilling(eventType, data)) {
      return cancelOutcome(await recheckConfirmedTombstone(env, services, eventID, eventType, data, subscriptionId, deleted.account_id, now));
    }
    return write(logStatement(db, eventID, "deleted_subscription", JSON.stringify({ eventType, subscriptionId }), now));
  }
  const plan = planForPrice(env, priceId);
  if (!plan) {
    return write(logStatement(db, eventID, "unknown_price", JSON.stringify({ eventType, priceId }), now));
  }
  const existingSubscription = await db.prepare(
    `SELECT id, account_id, paddle_customer_id, price_id, status, current_period_ends_at, occurred_at, event_id, attribution, updated_at
       FROM subscriptions WHERE id = ? AND source = 'paddle'`,
  ).bind(subscriptionId).first<SubscriptionRow>();
  const claimed = customAccountId(data);
  const unattributed = (reason: string, customerId: string | null, email: string | null): PaddleOutcome =>
    write(...unattributedStatements(db, eventID, eventType, data, subscriptionId, customerId, email, priceId, now, reason));
  if (claimed && !existingSubscription && !(await accountById(db, claimed))) {
    // custom_data names an account that does not exist. custom_data comes from
    // the browser and the deleted account's tickets are gone, so this proves
    // nothing: never canceled, never handed to another account by email; it
    // waits for a person.
    return unattributed("claimed_account_missing", customerIdOf(data), emailOf(data));
  }
  const customerId = customerIdOf(data);
  let email = emailOf(data);
  if (!email && customerId) {
    const client = services.paddleClient ?? new FetchPaddleClient(env.PADDLE_API_KEY || "", env.PADDLE_API_BASE || "https://api.paddle.com");
    try { email = await client.getCustomerEmail(customerId); } catch (error) {
      statements.push(logStatement(db, eventID, "customer_lookup_failed", JSON.stringify({ error: String(error) }), now));
    }
  }
  const verifiedCustomAccountId = await verifiedCheckoutAccountId(db, customAccountId(data), priceId ?? "");
  const owner = await paddleAccountOwner(db, existingSubscription, verifiedCustomAccountId, customerId, email);
  if (owner.kind === "conflict") {
    return paddleRetry(eventID, "customer_owner_conflict", { eventType, subscriptionId, customerId, reason: owner.reason });
  }
  const account = owner.kind === "account" ? owner.account : null;
  if (!account) {
    // A subscription of this product (its price matched) that no account has
    // and no account could take: no subscription row, no named account, no
    // account under its email and no account bound to its customer id. That
    // is only a guess that it is an orphan, so it is never canceled: it is
    // recorded for a person to check (refund or bind) and answers 200.
    // Without an email (customer lookup failed) nothing is known yet: 503.
    if (!existingSubscription && !claimed && email && !(await accountEmailTaken(db, email))
        && !(customerId && (await customerAccountIds(db, customerId)).length > 0)) {
      return unattributed("no_account", customerId, email);
    }
    return paddleRetry(eventID, "account_not_found", { eventType, subscriptionId });
  }
  const endsAt = periodEndsAt(data);
  if (!endsAt) return paddleRetry(eventID, "missing_billing_period", { eventType });
  const endSeconds = Math.floor(Date.parse(endsAt) / 1000);
  if (!Number.isFinite(endSeconds)) return paddleRetry(eventID, "invalid_billing_period", { eventType, endsAt });
  // A customer id is recorded on this account (account row or subscription
  // row) only when no other existing account owns it.
  const customerOwners = customerId ? await customerAccountIds(db, customerId) : [];
  const customerFree = !!customerId && customerOwners.every((id) => id === account.id);
  const recordedCustomer = customerFree ? customerId : null;
  // Hard: a redeemed ticket names this account, or the subscription row was
  // itself established that way. custom_data alone, a customer id or an email
  // only infer the owner.
  const hard = verifiedCustomAccountId === account.id
    || (owner.kind === "account" && owner.via === "subscription" && existingSubscription?.attribution === "hard");
  if (verifiedCustomAccountId && existingSubscription?.attribution === "hard"
      && existingSubscription.account_id !== verifiedCustomAccountId) {
    // Two proofs name different accounts: the recorded owner stays, nothing is
    // granted or canceled, a person decides.
    logHardConflict(eventID, subscriptionId, existingSubscription.account_id, verifiedCustomAccountId);
    return unattributed("hard_conflict", customerId, email);
  }
  if (await accountDeleting(db, account.id)) {
    // Canceled only when the subscription is proven to be this account's
    // (hard) and its ownership is not in open conflict. Otherwise it is
    // recorded for a person.
    if (!hard) return unattributed("deleting_account_guess", customerId, email);
    if (frozen) {
      return write(logStatement(db, eventID, "hard_conflict_frozen", JSON.stringify({ eventType, subscriptionId }), now));
    }
    return cancelOutcome(await cancelForDeletingAccount(env, services, eventID, eventType, data, account, subscriptionId, priceId,
                                                        hard ? recordedCustomer : null, endsAt, occurred, now));
  }
  const existing = existingSubscription;
  const sameSubscription = existing?.id === subscriptionId;
  const endingEvent = eventType === "subscription.canceled" || eventType === "subscription.paused"
    || eventType === "subscription.past_due" || endSeconds <= now;
  const priorEndSeconds = account.member_until ? Math.floor(Date.parse(account.member_until) / 1000) : 0;
  const effectiveEndSeconds = endingEvent && sameSubscription ? endSeconds : Math.max(priorEndSeconds, endSeconds);
  const effectiveEndsAt = effectiveEndSeconds === endSeconds ? endsAt : new Date(effectiveEndSeconds * 1000).toISOString();
  const member = effectiveEndSeconds > now;
  const isTransactionEvent = eventType.startsWith("transaction.");
  const status = isTransactionEvent
    ? existing?.status ?? "active"
    : stringValue(data.status)
      || (eventType.startsWith("subscription.") ? eventType.slice("subscription.".length) : "")
      || "completed";
  // The row as it will be. Status, price and period follow the newest event.
  // The owner does not depend on event order: a hard owner never changes,
  // hard evidence upgrades an inferred row (even from an event older than the
  // row), and an inferred row keeps its owner otherwise.
  const newer = !existing || occurred > existing.occurred_at
    || (occurred === existing.occurred_at && eventID > (existing.event_id ?? ""));
  const upgrading = hard && existing?.attribution === "inferred";
  const rowAccount = existing && existing.attribution === "hard" ? existing.account_id
    : !existing || hard ? account.id : existing.account_id;
  const rowAttribution = existing?.attribution === "hard" || hard ? "hard" : "inferred";
  // A hard row's customer id is portal access: it comes only from an event
  // that is itself hard evidence for that same account. A row upgraded from
  // inferred drops the customer id inferred events gave it.
  let rowCustomer: string | null;
  if (rowAttribution === "hard") {
    const proof = hard && rowAccount === account.id;
    if (!existing || upgrading) rowCustomer = proof ? recordedCustomer : null;
    else rowCustomer = proof && newer && recordedCustomer ? recordedCustomer : existing.paddle_customer_id;
  } else if (!existing) {
    rowCustomer = customerId ? recordedCustomer : account.paddle_customer_id;
  } else {
    rowCustomer = newer ? recordedCustomer ?? existing.paddle_customer_id : existing.paddle_customer_id;
  }
  const accountCustomer = recordedCustomer && (!account.paddle_customer_id || verifiedCustomAccountId === account.id)
    ? recordedCustomer
    : null;
  // What this decision was read from. Checked again inside the batch.
  guard.add("EXISTS (SELECT 1 FROM accounts WHERE id = ?)", account.id)
    .add(`NOT ${accountDeletingSql("?")}`, account.id)
    .add("NOT EXISTS (SELECT 1 FROM deleted_paddle_subscriptions WHERE subscription_id = ?)", subscriptionId);
  if (existing) {
    guard.add(
      `EXISTS (SELECT 1 FROM subscriptions WHERE id = ? AND source = 'paddle' AND account_id = ? AND attribution = ?
                  AND paddle_customer_id IS ? AND price_id IS ? AND status IS ? AND current_period_ends_at IS ?
                  AND occurred_at IS ? AND event_id IS ? AND updated_at IS ?)`,
      existing.id, existing.account_id, existing.attribution, existing.paddle_customer_id, existing.price_id, existing.status,
      existing.current_period_ends_at, existing.occurred_at, existing.event_id, existing.updated_at,
    );
  } else {
    guard.add("NOT EXISTS (SELECT 1 FROM subscriptions WHERE id = ?)", subscriptionId);
  }
  if (recordedCustomer) {
    guard.add(
      `NOT EXISTS (SELECT 1 FROM accounts WHERE paddle_customer_id = ? AND id <> ?)
       AND NOT EXISTS (SELECT 1 FROM subscriptions s JOIN accounts a ON a.id = s.account_id
                        WHERE s.source = 'paddle' AND s.paddle_customer_id = ? AND s.account_id <> ?)`,
      recordedCustomer, account.id, recordedCustomer, account.id,
    );
  }
  const keep = <T>(fresh: T, old: T | undefined): T => (newer || old === undefined ? fresh : old);
  statements.push(
    db.prepare(
      `INSERT INTO subscriptions
        (id, account_id, source, original_transaction_id, paddle_customer_id, price_id, status,
         current_period_ends_at, occurred_at, updated_at, event_id, attribution)
       VALUES (?1, ?2, 'paddle', NULL, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
       ON CONFLICT(id) DO UPDATE SET
         account_id = excluded.account_id, paddle_customer_id = excluded.paddle_customer_id,
         price_id = excluded.price_id, status = excluded.status,
         current_period_ends_at = excluded.current_period_ends_at, occurred_at = excluded.occurred_at,
         updated_at = excluded.updated_at, event_id = excluded.event_id, attribution = excluded.attribution`,
    ).bind(subscriptionId, rowAccount, rowCustomer,
      keep(priceId, existing?.price_id), keep(status, existing?.status),
      keep(endsAt, existing?.current_period_ends_at), keep(occurred, existing?.occurred_at),
      now, keep<string | null>(eventID, existing?.event_id), rowAttribution),
    db.prepare(
      `UPDATE accounts
          SET plan = ?, member_until = ?, membership_verified_at = ?, membership_event_at = ?, membership_event_id = ?,
              paddle_customer_id = COALESCE(?, paddle_customer_id), updated_at = ?
        WHERE id = ? AND (
          membership_event_at IS NULL OR membership_event_at < ?
          OR (membership_event_at = ? AND COALESCE(membership_event_id, '') < ?)
        )`,
    ).bind(member ? "member" : "free", effectiveEndsAt, now, occurred, eventID, accountCustomer, now,
      account.id, occurred, occurred, eventID),
    clearUnattributedStatement(db, subscriptionId),
    db.prepare(
      `INSERT INTO entitlements (
         account_id, platform, environment, source, plan, member_until, will_renew,
         original_transaction_id, event_at, event_id, updated_at
       ) VALUES (?1, 'desktop', '', 'paddle', ?2, ?3, ?4, NULL, ?5, ?6, ?7)
       ON CONFLICT(account_id, platform, environment) DO UPDATE SET
         source = excluded.source,
         plan = excluded.plan,
         member_until = excluded.member_until,
         will_renew = excluded.will_renew,
         event_at = excluded.event_at,
         event_id = excluded.event_id,
         updated_at = excluded.updated_at
       WHERE entitlements.event_at IS NULL
          OR entitlements.event_at < excluded.event_at
          OR (entitlements.event_at = excluded.event_at AND COALESCE(entitlements.event_id, '') < excluded.event_id)`,
    ).bind(account.id, member ? "member" : "free", effectiveEndsAt, paddleWillRenew(status), occurred, eventID, now),
  );
  if (member) statements.push(releasePurgeClaimStatement(db, account.id));
  return write();
}

function paddleClientFor(env: Env, services: WorkerServices): PaddleClient {
  return services.paddleClient ?? new FetchPaddleClient(env.PADDLE_API_KEY || "", env.PADDLE_API_BASE || "https://api.paddle.com");
}

/**
 * A Paddle event links a subscription to an account in deleting. No membership
 * is granted. The subscription row is recorded first, so the deletion's own
 * cancel pass finds it even if this cancel fails; then Paddle is asked to cancel
 * and a tombstone is written. A failed cancel answers 503 so Paddle retries.
 */
async function cancelForDeletingAccount(
  env: Env,
  services: WorkerServices,
  eventID: string,
  eventType: string,
  data: Record<string, unknown>,
  account: AccountRow,
  subscriptionId: string,
  priceId: string | null,
  customerId: string | null,
  endsAt: string,
  occurred: number,
  now: number,
): Promise<boolean> {
  const status = eventType.startsWith("transaction.")
    ? "active"
    : stringValue(data.status) || (eventType.startsWith("subscription.") ? eventType.slice("subscription.".length) : "") || "active";
  // A hard owner already recorded for another account is never replaced.
  try {
    await env.DB.prepare(
      `INSERT INTO subscriptions
        (id, account_id, source, original_transaction_id, paddle_customer_id, price_id, status,
         current_period_ends_at, occurred_at, updated_at, event_id, attribution)
       SELECT ?1, ?2, 'paddle', NULL, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'hard'
        WHERE EXISTS (SELECT 1 FROM accounts WHERE id = ?2)
       ON CONFLICT(id) DO UPDATE SET
         account_id = CASE WHEN subscriptions.attribution = 'hard' THEN subscriptions.account_id ELSE excluded.account_id END,
         paddle_customer_id = CASE WHEN subscriptions.attribution = 'hard' AND subscriptions.account_id <> excluded.account_id
                                   THEN subscriptions.paddle_customer_id
                                   ELSE COALESCE(?10, subscriptions.paddle_customer_id) END,
         current_period_ends_at = CASE WHEN subscriptions.attribution = 'hard' AND subscriptions.account_id <> excluded.account_id
                                       THEN subscriptions.current_period_ends_at ELSE excluded.current_period_ends_at END,
         updated_at = excluded.updated_at,
         attribution = 'hard'`,
    ).bind(subscriptionId, account.id, customerId,
      priceId, status, endsAt, occurred, now, eventID, customerId).run();
  } catch (error) {
    if (!isForeignKeyError(error)) throw error;
  }
  const written = await env.DB.prepare("SELECT account_id FROM subscriptions WHERE id = ?")
    .bind(subscriptionId).first<{ account_id: string }>();
  if (!written) {
    return recordUnattributed(env.DB, eventID, eventType, data, subscriptionId, customerId, emailOf(data), priceId, now, "account_missing");
  }
  if (written.account_id !== account.id) {
    return recordHardConflict(env.DB, eventID, eventType, data, subscriptionId, customerId, emailOf(data), priceId, now,
                              written.account_id, account.id);
  }
  await clearUnattributedStatement(env.DB, subscriptionId).run();
  // Only Paddle's cancel answer (or its live read) confirms; the event's own
  // scheduled_change may be older than a later undo.
  try { await paddleClientFor(env, services).cancelSubscription(subscriptionId); } catch (error) {
    paddleRetry(eventID, "deleting_account_cancel_failed", { eventType, subscriptionId, error: String(error) });
    return false;
  }
  await writePaddleTombstones(env.DB, account.id, account.email, [subscriptionId], now, true);
  await logWebhook(env.DB, eventID, "deleting_account_subscription_canceled", JSON.stringify({ eventType, subscriptionId }), now);
  return true;
}

/**
 * An event saying the subscription can still bill: a completed transaction, or
 * a subscription in active, trialing or past_due (whatever scheduled_change it
 * carries, which may predate an undo).
 */
function eventKeepsBilling(eventType: string, data: Record<string, unknown>): boolean {
  if (eventType.startsWith("transaction.")) return true;
  const status = stringValue(data.status) || eventType.slice("subscription.".length);
  return status === "active" || status === "trialing" || status === "past_due";
}

/**
 * A confirmed tombstone met an event that can still bill. Paddle is asked live:
 * canceled, scheduled to cancel or gone leaves it as it is. Otherwise the
 * scheduled cancel was undone, so the tombstone is queued again (unconfirmed,
 * for the cron) and canceled now. A failed read or cancel answers 503.
 */
async function recheckConfirmedTombstone(
  env: Env,
  services: WorkerServices,
  eventID: string,
  eventType: string,
  data: Record<string, unknown>,
  subscriptionId: string,
  accountId: string,
  now: number,
): Promise<boolean> {
  const client = paddleClientFor(env, services);
  let settled: boolean;
  try {
    settled = client.cancelSettled ? await client.cancelSettled(subscriptionId) : false;
  } catch (error) {
    paddleRetry(eventID, "deleted_subscription_recheck_failed", { eventType, subscriptionId, error: String(error) });
    return false;
  }
  if (settled) {
    await logWebhook(env.DB, eventID, "deleted_subscription", JSON.stringify({ eventType, subscriptionId }), now);
    return true;
  }
  await env.DB.prepare("UPDATE deleted_paddle_subscriptions SET cancel_confirmed_at = NULL WHERE subscription_id = ?")
    .bind(subscriptionId).run();
  await logWebhook(env.DB, eventID, "deleted_subscription_requeued", JSON.stringify({ eventType, subscriptionId }), now);
  return cancelOrphanSubscription(env, services, eventID, eventType, data, subscriptionId, accountId, now);
}

/** The subscription id an event names: data.id of a subscription event, data.subscription_id of a transaction. */
function realSubscriptionId(eventType: string, data: Record<string, unknown>): string {
  return stringValue(data.subscription_id) || (eventType.startsWith("subscription.") ? stringValue(data.id) : "");
}

/** Existing accounts a Paddle customer id is bound to, on the account or on one of its subscriptions. */
async function customerAccountIds(db: D1Database, customerId: string): Promise<string[]> {
  const rows = (await db.prepare(
    `SELECT id AS account_id FROM accounts WHERE paddle_customer_id = ?1
     UNION
     SELECT s.account_id FROM subscriptions s JOIN accounts a ON a.id = s.account_id
      WHERE s.source = 'paddle' AND s.paddle_customer_id = ?1`,
  ).bind(customerId).all<{ account_id: string }>()).results;
  return rows.map((row) => row.account_id);
}

type PaddleOwner =
  | { kind: "account"; account: AccountRow; via: "subscription" | "ticket" | "customer" | "email" }
  | { kind: "conflict"; reason: string }
  | { kind: "none" };

/**
 * The account a Paddle event belongs to, in this order, first match wins:
 * 1. the account of a hard local subscription row;
 * 2. the account a redeemed checkout ticket names (existing): it outranks an
 *    inferred row, whichever account that row names;
 * 3. the account of an inferred local subscription row;
 * 4. the one existing account the customer id is bound to (bound to several: conflict);
 * 5. only when the customer id is bound to no account: the account under the
 *    email, unless it is bound to another customer id (conflict).
 * A conflict answers 503 and records nothing.
 */
async function paddleAccountOwner(
  db: D1Database,
  subscription: { account_id: string; attribution: "hard" | "inferred" } | null,
  verifiedCustomAccountID: string | null,
  customerId: string | null,
  email: string | null,
): Promise<PaddleOwner> {
  if (subscription?.attribution === "hard") {
    const bySubscription = await accountById(db, subscription.account_id);
    if (bySubscription) return { kind: "account", account: bySubscription, via: "subscription" };
  }
  if (verifiedCustomAccountID) {
    const byTicket = await accountById(db, verifiedCustomAccountID);
    if (byTicket) return { kind: "account", account: byTicket, via: "ticket" };
  }
  if (subscription) {
    const bySubscription = await accountById(db, subscription.account_id);
    if (bySubscription) return { kind: "account", account: bySubscription, via: "subscription" };
  }
  if (customerId) {
    const ids = await customerAccountIds(db, customerId);
    if (ids.length > 1) return { kind: "conflict", reason: "customer_bound_to_several_accounts" };
    if (ids.length === 1) {
      const byCustomer = await accountById(db, ids[0]);
      if (byCustomer) return { kind: "account", account: byCustomer, via: "customer" };
    }
  }
  if (!email) return { kind: "none" };
  const byEmail = await db.prepare(`SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE email = ?`).bind(email).first<AccountRow>();
  if (!byEmail) return { kind: "none" };
  const otherCustomer = await db.prepare(
    `SELECT 1 AS bound FROM accounts WHERE id = ?1 AND paddle_customer_id IS NOT NULL AND paddle_customer_id <> COALESCE(?2, '')
     UNION ALL
     SELECT 1 FROM subscriptions WHERE account_id = ?1 AND source = 'paddle'
        AND paddle_customer_id IS NOT NULL AND paddle_customer_id <> COALESCE(?2, '')
     LIMIT 1`,
  ).bind(byEmail.id, customerId).first();
  if (otherCustomer) return { kind: "conflict", reason: "email_account_bound_to_other_customer" };
  return { kind: "account", account: byEmail, via: "email" };
}

/**
 * On an existing paddle_unattributed entry: an open hard_conflict keeps its
 * reason (only a person closes it, by setting resolved_at); a new hard_conflict
 * reopens a resolved one.
 */
const UNATTRIBUTED_REASON_UPDATE = `reason = CASE
           WHEN COALESCE(paddle_unattributed.reason, '') = 'hard_conflict' AND paddle_unattributed.resolved_at IS NULL
             THEN paddle_unattributed.reason
           ELSE excluded.reason END,
         resolved_at = CASE WHEN excluded.reason = 'hard_conflict' THEN NULL ELSE paddle_unattributed.resolved_at END`;

function logStatement(db: D1Database, eventIdValue: string, kind: string, detail: string, now: number): D1PreparedStatement {
  console.warn(JSON.stringify({ kind, event_id: eventIdValue || undefined, detail }));
  return db.prepare("INSERT INTO webhook_logs (id, event_id, kind, detail, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), eventIdValue || null, kind, detail, now);
}

/**
 * A Paddle subscription of this product that only a customer id or email guess
 * ties to no account (or to an account in deleting), or whose ownership is in
 * conflict. It is never canceled automatically: the row waits for a person,
 * the event answers 200 so Paddle stops resending, and the log line carries
 * no personal data.
 */
function unattributedStatements(
  db: D1Database,
  eventID: string,
  eventType: string,
  data: Record<string, unknown>,
  subscriptionId: string,
  customerId: string | null,
  email: string | null,
  priceId: string | null,
  now: number,
  reason: string,
): D1PreparedStatement[] {
  const status = stringValue(data.status) || null;
  return [
    db.prepare(
      `INSERT INTO paddle_unattributed
         (subscription_id, customer_id, email, price_id, status, first_seen_at, last_seen_at, event_id, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(subscription_id) DO UPDATE SET
         customer_id = COALESCE(excluded.customer_id, paddle_unattributed.customer_id),
         email = COALESCE(excluded.email, paddle_unattributed.email),
         price_id = COALESCE(excluded.price_id, paddle_unattributed.price_id),
         status = COALESCE(excluded.status, paddle_unattributed.status),
         last_seen_at = excluded.last_seen_at,
         event_id = excluded.event_id,
         ${UNATTRIBUTED_REASON_UPDATE}`,
    ).bind(subscriptionId, customerId, email, priceId, status, now, now, eventID, reason),
    logStatement(db, eventID, "paddle_unattributed", JSON.stringify({ eventType, subscriptionId, reason }), now),
  ];
}

/** unattributedStatements, written at once (cancel paths). */
async function recordUnattributed(
  db: D1Database,
  eventID: string,
  eventType: string,
  data: Record<string, unknown>,
  subscriptionId: string,
  customerId: string | null,
  email: string | null,
  priceId: string | null,
  now: number,
  reason: string,
): Promise<boolean> {
  await db.batch(unattributedStatements(db, eventID, eventType, data, subscriptionId, customerId, email, priceId, now, reason));
  return true;
}

/**
 * The subscription now has an account (or a proven deleted one): no longer
 * waiting for a person. An open hard_conflict entry stays: only a person
 * closes it.
 */
function clearUnattributedStatement(db: D1Database, subscriptionId: string): D1PreparedStatement {
  return db.prepare(
    `DELETE FROM paddle_unattributed WHERE subscription_id = ?
        AND NOT (COALESCE(reason, '') = 'hard_conflict' AND resolved_at IS NULL)`,
  ).bind(subscriptionId);
}

function logHardConflict(eventID: string, subscriptionId: string, recordedAccountId: string, claimedAccountId: string): void {
  console.error(JSON.stringify({ kind: "paddle_hard_conflict", event_id: eventID, subscriptionId,
                                 recorded: recordedAccountId, claimed: claimedAccountId }));
}

/**
 * Two hard proofs name different accounts for one subscription. The recorded
 * owner is kept; the event waits for a person and answers 200.
 */
async function recordHardConflict(
  db: D1Database,
  eventID: string,
  eventType: string,
  data: Record<string, unknown>,
  subscriptionId: string,
  customerId: string | null,
  email: string | null,
  priceId: string | null,
  now: number,
  recordedAccountId: string,
  claimedAccountId: string,
): Promise<boolean> {
  logHardConflict(eventID, subscriptionId, recordedAccountId, claimedAccountId);
  return recordUnattributed(db, eventID, eventType, data, subscriptionId, customerId, email, priceId, now, "hard_conflict");
}

function isForeignKeyError(error: unknown): boolean {
  return /FOREIGN KEY/i.test(String(error instanceof Error ? error.message : error));
}

async function accountEmailTaken(db: D1Database, email: string): Promise<boolean> {
  return (await db.prepare("SELECT 1 AS taken FROM accounts WHERE email = ?").bind(email).first()) !== null;
}

/**
 * A Paddle event for a subscription no existing account can take: its account
 * was deleted (unconfirmed tombstone, or a confirmed tombstone whose cancel
 * Paddle undid). custom_data alone and guesses from a customer id or email
 * never land here (recordUnattributed). Paddle is asked to cancel; only
 * its answer writes cancel_confirmed_at. A failed cancel answers 503 so Paddle
 * retries; an unconfirmed tombstone is also retried by the cron.
 */
async function cancelOrphanSubscription(
  env: Env,
  services: WorkerServices,
  eventID: string,
  eventType: string,
  data: Record<string, unknown>,
  subscriptionId: string,
  accountId: string,
  now: number,
): Promise<boolean> {
  // Queued for the cron before Paddle is asked, so a failed cancel (503) is
  // retried even after Paddle stops resending. Only a real subscription id is
  // queued (a transaction event without one carries the transaction id).
  if (realSubscriptionId(eventType, data) === subscriptionId) {
    await writePaddleTombstones(env.DB, accountId, null, [subscriptionId], now, false);
  }
  try { await paddleClientFor(env, services).cancelSubscription(subscriptionId); } catch (error) {
    paddleRetry(eventID, "orphan_subscription_cancel_failed", { eventType, subscriptionId, error: String(error) });
    return false;
  }
  if (realSubscriptionId(eventType, data) === subscriptionId) {
    await writePaddleTombstones(env.DB, accountId, null, [subscriptionId], now, true);
  }
  await clearUnattributedStatement(env.DB, subscriptionId).run();
  await logWebhook(env.DB, eventID, "orphan_subscription_canceled", JSON.stringify({ eventType, subscriptionId }), now);
  return true;
}

async function writePaddleTombstones(
  db: D1Database, accountId: string, email: string | null, ids: string[], now: number, confirmed: boolean,
): Promise<void> {
  if (ids.length === 0) return;
  await db.batch(paddleTombstones(db, accountId, email, ids, now, confirmed));
}

/** Upserts tombstones. A confirmed cancel is never cleared by a later write. */
const TOMBSTONE_CONFLICT = `ON CONFLICT(subscription_id) DO UPDATE SET
       email = CASE WHEN deleted_paddle_subscriptions.email = '' THEN excluded.email ELSE deleted_paddle_subscriptions.email END,
       cancel_confirmed_at = COALESCE(deleted_paddle_subscriptions.cancel_confirmed_at, excluded.cancel_confirmed_at)`;

/** confirmed: Paddle confirmed the cancel of every id (call succeeded, or reported canceled). */
function paddleTombstones(
  db: D1Database, accountId: string, email: string | null, ids: string[], now: number, confirmed: boolean,
): D1PreparedStatement[] {
  return ids.map((id) => db.prepare(
    `INSERT INTO deleted_paddle_subscriptions (subscription_id, account_id, email, deleted_at, cancel_confirmed_at)
     VALUES (?, ?, ?, ?, ?)
     ${TOMBSTONE_CONFLICT}`,
  ).bind(id, accountId, email ?? "", now, confirmed ? now : null));
}

/**
 * Confirms the cancel of every Paddle subscription of the account that has no
 * confirmed tombstone yet: a row Paddle already reported canceled is confirmed
 * as is, every other row (whatever its period says) is canceled through the
 * API. Queried fresh on each call, so a subscription that arrived after
 * deletion started is caught too. Throws on the first failed cancel; returns
 * the ids confirmed before that.
 */
async function cancelOpenPaddleSubscriptions(
  db: D1Database,
  client: PaddleClient,
  accountId: string,
  onConfirmed: (id: string) => Promise<void>,
): Promise<string[]> {
  const rows = (await db.prepare(
    `SELECT id, status FROM subscriptions
      WHERE account_id = ? AND source = 'paddle' AND attribution = 'hard'
        AND NOT ${openHardConflictSql("subscriptions.id")}
        AND id NOT IN (SELECT subscription_id FROM deleted_paddle_subscriptions WHERE cancel_confirmed_at IS NOT NULL)`,
  ).bind(accountId).all<{ id: string; status: string }>()).results;
  const confirmed: string[] = [];
  for (const subscription of rows) {
    if (subscription.status !== "canceled") await client.cancelSubscription(subscription.id);
    confirmed.push(subscription.id);
    await onConfirmed(subscription.id);
  }
  return confirmed;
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

async function logWebhook(db: D1Database, eventIdValue: string, kind: string, detail: string, now: number): Promise<void> {
  await db.prepare("INSERT INTO webhook_logs (id, event_id, kind, detail, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), eventIdValue || null, kind, detail, now).run();
  console.warn(JSON.stringify({ kind, event_id: eventIdValue || undefined, detail }));
}

async function deleteAccount(request: Request, env: Env, now: number, origin: string, services: WorkerServices): Promise<Response> {
  const session = await requireSession(request, env, now, origin);
  if (session instanceof Response) return session;
  const accountId = session.account.id;
  // Order: cancel billing, mark the account as deleting (cloud writes and new
  // purchases stop), cancel again whatever arrived since, empty R2 and check
  // the prefix, then remove every row. A retry after any failure resumes from
  // the mark; subscriptions already canceled have tombstones and are skipped.
  const cloud = await env.DB.prepare(
    `SELECT (SELECT deleting_at FROM cloud_accounts WHERE account_id = ?1) AS deleting_at,
            (SELECT COUNT(*) FROM cloud_items WHERE account_id = ?1)
              + (SELECT COUNT(*) FROM pending_uploads WHERE account_id = ?1) AS cloud_rows`,
  ).bind(accountId).first<{ deleting_at: number | null; cloud_rows: number }>();
  if (!env.SCROLL_CLOUD && Number(cloud?.cloud_rows ?? 0) > 0) {
    // Rows without a reachable bucket: removing them would strand the objects.
    return json({ error: "cloud_unavailable" }, 503, origin);
  }
  const client = paddleClientFor(env, services);
  if (cloud?.deleting_at === null || cloud?.deleting_at === undefined) {
    // First call: billing is canceled before anything is marked, so a failed cancel leaves the account as it was.
    let canceled: string[];
    try { canceled = await cancelOpenPaddleSubscriptions(env.DB, client, accountId, async () => {}); } catch (error) {
      console.error(JSON.stringify({ kind: "account_delete_cancel_failed", error: String(error) }));
      return json({ error: "subscription_cancel_failed" }, 502, origin);
    }
    try {
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO cloud_accounts (account_id, quota_bytes, updated_at, deleting_at) VALUES (?, NULL, ?, ?)
           ON CONFLICT(account_id) DO UPDATE SET
             deleting_at = COALESCE(cloud_accounts.deleting_at, excluded.deleting_at),
             updated_at = excluded.updated_at`,
        ).bind(accountId, now, now),
        // Tombstones mark these as canceled, so the cancel pass below and later retries skip them.
        ...paddleTombstones(env.DB, accountId, session.account.email, canceled, now, true),
      ]);
    } catch (error) {
      console.error(JSON.stringify({ kind: "account_delete_mark_failed", error: String(error) }));
      return json({ error: "account_delete_failed" }, 502, origin);
    }
  }
  const finished = await finishAccountDeletion(env.DB, env.SCROLL_CLOUD, client, { id: accountId, email: session.account.email }, now);
  if (!finished.ok) return json({ error: finished.error }, 502, origin);
  return json({ ok: true, apple_subscription_active: finished.appleSubscriptionActive }, 200, origin);
}

type DeletionOutcome = { ok: true; appleSubscriptionActive: boolean }
  | { ok: false; error: "subscription_cancel_failed" | "cloud_delete_failed" | "account_delete_failed" };

/**
 * The steps of account deletion once the account is marked deleting: cancel
 * every Paddle subscription still open (queried fresh, so one that arrived
 * during deletion is caught), empty R2 and check the prefix, then remove every
 * row in one D1 batch. Any failure stops before the batch. Used by DELETE /account and by the cron that resumes
 * deletions left in deleting for more than 24 hours. email is null when the
 * accounts row is already gone; then only cloud rows remain to remove.
 */
async function finishAccountDeletion(
  db: D1Database,
  bucket: R2Bucket | undefined,
  client: PaddleClient,
  account: { id: string; email: string | null },
  now: number,
): Promise<DeletionOutcome> {
  const accountId = account.id;
  const confirmCancels = async (): Promise<boolean> => {
    try {
      await cancelOpenPaddleSubscriptions(db, client, accountId,
        (id) => writePaddleTombstones(db, accountId, account.email, [id], now, true));
      return true;
    } catch (error) {
      console.error(JSON.stringify({ kind: "account_delete_cancel_failed", error: String(error) }));
      return false;
    }
  };
  if (!(await confirmCancels())) return { ok: false, error: "subscription_cancel_failed" };
  if (bucket) {
    try {
      await purgeAccountObjects(bucket, accountId);
      if (!(await accountPrefixEmpty(bucket, accountId))) throw new Error("objects left under the account prefix");
    } catch (error) {
      console.error(JSON.stringify({ kind: "account_delete_cloud_failed", error: String(error) }));
      return { ok: false, error: "cloud_delete_failed" };
    }
  }
  // Again right before the batch: a subscription a webhook recorded while R2
  // was being emptied must be confirmed canceled too, or nothing is removed.
  if (!(await confirmCancels())) return { ok: false, error: "subscription_cancel_failed" };
  const email = account.email;
  const iosRows = email === null ? [] : (await db.prepare(
    `SELECT plan, member_until, original_transaction_id FROM entitlements
      WHERE account_id = ? AND platform = 'ios'`,
  ).bind(accountId).all<{ plan: string; member_until: string | null; original_transaction_id: string | null }>()).results;
  // Every Paddle row still present when the batch runs gets a tombstone. One a
  // webhook recorded after the check above stays unconfirmed (unless Paddle
  // reported it canceled); the next cron run cancels it (cancelUnconfirmedTombstones).
  const tombstones = [db.prepare(
    `INSERT INTO deleted_paddle_subscriptions (subscription_id, account_id, email, deleted_at, cancel_confirmed_at)
     SELECT id, account_id, ?2, ?3, CASE WHEN status = 'canceled' THEN ?3 ELSE NULL END
       FROM subscriptions WHERE account_id = ?1 AND source = 'paddle' AND attribution = 'hard'
        AND NOT ${openHardConflictSql("subscriptions.id")}
     ${TOMBSTONE_CONFLICT}`,
  ).bind(accountId, email ?? "", now),
    // Inferred rows are never canceled: they wait for a person, with the
    // customer id and price they carried. The deletion is not held up. A hard
    // row in open conflict keeps its hard_conflict entry and is not canceled.
    db.prepare(
      `INSERT INTO paddle_unattributed
         (subscription_id, customer_id, email, price_id, status, first_seen_at, last_seen_at, event_id, reason)
       SELECT id, paddle_customer_id, NULL, price_id, status, ?2, ?2, COALESCE(event_id, 'account_deletion'), 'account_deleted'
         FROM subscriptions WHERE account_id = ?1 AND source = 'paddle' AND attribution = 'inferred'
       ON CONFLICT(subscription_id) DO UPDATE SET
         customer_id = COALESCE(excluded.customer_id, paddle_unattributed.customer_id),
         price_id = COALESCE(excluded.price_id, paddle_unattributed.price_id),
         status = COALESCE(excluded.status, paddle_unattributed.status),
         last_seen_at = excluded.last_seen_at,
         ${UNATTRIBUTED_REASON_UPDATE}`,
    ).bind(accountId, now)];
  const appleSubscriptionActive = iosRows.some((row) => row.plan === "member" && (untilSeconds(row.member_until) ?? 0) > now);
  const appleTombstones = iosRows.flatMap((row) => row.original_transaction_id ? [db.prepare(
    `INSERT OR REPLACE INTO deleted_apple_transactions (original_transaction_id, account_id, email, deleted_at)
     VALUES (?, ?, ?, ?)`,
  ).bind(row.original_transaction_id, accountId, email, now)] : []);
  const rowDeletes = [
    ...tombstones,
    ...appleTombstones,
    ...cloudRowDeletes(db, accountId),
    db.prepare("DELETE FROM entitlements WHERE account_id = ?").bind(accountId),
    db.prepare("DELETE FROM reconcile_events WHERE account_id = ?").bind(accountId),
    db.prepare("DELETE FROM usage_events WHERE account_id = ?").bind(accountId),
    db.prepare("DELETE FROM usage_daily WHERE account_id = ?").bind(accountId),
    db.prepare("DELETE FROM checkout_tickets WHERE account_id = ?").bind(accountId),
    ...(email === null ? [] : [db.prepare("DELETE FROM auth_codes WHERE email = ?").bind(email)]),
    db.prepare("DELETE FROM subscriptions WHERE account_id = ?").bind(accountId),
    db.prepare("DELETE FROM sessions WHERE account_id = ?").bind(accountId),
    db.prepare("DELETE FROM accounts WHERE id = ?").bind(accountId),
  ];
  try { await db.batch(rowDeletes); } catch (error) {
    console.error(JSON.stringify({ kind: "account_delete_rows_failed", error: String(error) }));
    return { ok: false, error: "account_delete_failed" };
  }
  return { ok: true, appleSubscriptionActive };
}

/** Unconfirmed tombstones the cron tries to cancel per run. */
const TOMBSTONE_SWEEP_PAGE = 20;

/**
 * Cron step: asks Paddle to cancel every tombstoned subscription whose cancel
 * is not confirmed, including those of deletions that already finished (a
 * webhook recorded the subscription after the deletion's last check). A
 * refused cancel whose read answers 404 counts as done (FetchPaddleClient).
 * A success writes cancel_confirmed_at; a failure is logged and retried on
 * the next run.
 */
async function cancelUnconfirmedTombstones(
  db: D1Database, client: PaddleClient, now: number,
): Promise<{ confirmed: number; failed: number }> {
  const rows = (await db.prepare(
    `SELECT subscription_id FROM deleted_paddle_subscriptions
      WHERE cancel_confirmed_at IS NULL AND NOT ${openHardConflictSql("deleted_paddle_subscriptions.subscription_id")}
      ORDER BY deleted_at, subscription_id LIMIT ?`,
  ).bind(TOMBSTONE_SWEEP_PAGE).all<{ subscription_id: string }>()).results;
  let confirmed = 0;
  let failed = 0;
  for (const { subscription_id: subscriptionId } of rows) {
    try {
      await client.cancelSubscription(subscriptionId);
    } catch (error) {
      failed += 1;
      console.error(JSON.stringify({ kind: "tombstone_cancel_failed", subscription_id: subscriptionId, error: String(error) }));
      continue;
    }
    await db.prepare(
      "UPDATE deleted_paddle_subscriptions SET cancel_confirmed_at = ? WHERE subscription_id = ? AND cancel_confirmed_at IS NULL",
    ).bind(now, subscriptionId).run();
    await clearUnattributedStatement(db, subscriptionId).run();
    confirmed += 1;
  }
  return { confirmed, failed };
}

/** Deletions left in deleting longer than this are finished by the cron. */
const DELETION_RESUME_AFTER_SECONDS = 24 * 60 * 60;

/** Cron hook: finishes one account stuck in deleting. Throws on failure so the run logs and skips it. */
async function resumeAccountDeletion(db: D1Database, bucket: R2Bucket, accountId: string, now: number, client: PaddleClient): Promise<void> {
  const account = await db.prepare("SELECT email FROM accounts WHERE id = ?").bind(accountId).first<{ email: string }>();
  const outcome = await finishAccountDeletion(db, bucket, client, { id: accountId, email: account?.email ?? null }, now);
  if (!outcome.ok) throw new Error(outcome.error);
}

function untilSeconds(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : null;
}

function sqlBool(value: number | boolean | string | null | undefined): boolean | null {
  if (value === null || value === undefined) return null;
  if (value === true || value === 1 || value === "1") return true;
  if (value === false || value === 0 || value === "0") return false;
  return null;
}

function millisValue(value: unknown): number | null {
  let milliseconds: number | null = null;
  if (typeof value === "number" && Number.isFinite(value) && Number.isInteger(value)) milliseconds = value;
  else if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    milliseconds = Number.isSafeInteger(parsed) ? parsed : null;
  }
  if (milliseconds === null || milliseconds <= 0 || milliseconds > MAX_APPLE_DATE_MILLIS) return null;
  return milliseconds;
}

function isoFromMillis(milliseconds: number): string {
  return new Date(milliseconds).toISOString();
}

function paddleWillRenew(status: string): number | null {
  if (status === "canceled" || status === "paused") return 0;
  if (status === "active" || status === "trialing" || status === "past_due") return 1;
  return null;
}

function appleWillRenew(autoRenewStatus: unknown, subtype: string): number | null {
  const status = typeof autoRenewStatus === "number"
    ? autoRenewStatus
    : typeof autoRenewStatus === "string" && /^-?\d+$/.test(autoRenewStatus.trim())
      ? Number(autoRenewStatus.trim())
      : null;
  if (status === 1) return 1;
  if (status === 0) return 0;
  if (subtype === "AUTO_RENEW_ENABLED") return 1;
  if (subtype === "AUTO_RENEW_DISABLED") return 0;
  return null;
}

function appleEnvironment(...records: Array<Record<string, unknown> | undefined>): string | null {
  for (const record of records) {
    const value = stringValue(record?.environment).trim();
    if (value) return value;
  }
  return null;
}

async function noteAppleSandbox(db: D1Database, eventId: string, environment: string | null, detail: string, now: number): Promise<void> {
  if (environment !== "Sandbox") return;
  await logWebhook(db, eventId, "apple_sandbox_transaction", detail, now);
}

function appleVerifyOptions(env: Env, now: number, services: WorkerServices, requireIdentity: boolean): AppleVerifyOptions {
  // Sandbox stays in the live allow-list. App Review runs the production app,
  // and those purchases are Sandbox transactions posted to this worker.
  // Rejecting Sandbox here would fail review. Only this bundle's sandbox
  // testers and TestFlight testers can create those transactions.
  return {
    rootDer: services.appleRootDer ?? APPLE_ROOT_CA_G3_DER,
    now,
    bundleId: (env.APPLE_BUNDLE_ID || "").trim(),
    environments: (env.APPLE_ENVIRONMENTS || "").split(",").map((item) => item.trim()).filter((item) => item.length > 0),
    requireIdentity,
  };
}

async function appleAccountTokenForMe(db: D1Database, account: AccountRow): Promise<string | null> {
  if (UUID_PATTERN.test(account.id)) return null;
  if (account.apple_account_token) return account.apple_account_token;
  const created = crypto.randomUUID();
  await db.prepare("UPDATE accounts SET apple_account_token = ? WHERE id = ? AND apple_account_token IS NULL")
    .bind(created, account.id).run();
  const row = await db.prepare("SELECT apple_account_token FROM accounts WHERE id = ?")
    .bind(account.id).first<{ apple_account_token: string | null }>();
  return row?.apple_account_token ?? created;
}

async function platformPayload(
  db: D1Database,
  account: AccountRow,
  now: number,
  iosEnvironment: "Sandbox" | "Production",
): Promise<Record<string, unknown>> {
  const rows = await db.prepare(
    `SELECT account_id, platform, environment, source, plan, member_until, will_renew, original_transaction_id, event_at, event_id
       FROM entitlements WHERE account_id = ?`,
  ).bind(account.id).all<EntitlementRow>();
  const desktop = rows.results.find((row) => row.platform === "desktop") ?? null;
  const ios = rows.results.find((row) => row.platform === "ios" && row.environment === iosEnvironment) ?? null;
  const desktopMember = membershipIsActive(account, now);
  const iosMember = iosIsActive(ios, now);
  return {
    desktop: {
      plan: desktopMember ? "member" : "free",
      member_until: account.member_until,
      source: desktop?.source ?? null,
      will_renew: sqlBool(desktop?.will_renew),
    },
    ios: {
      plan: iosMember ? "member" : "free",
      member_until: ios?.member_until ?? null,
      source: ios?.source ?? null,
      will_renew: sqlBool(ios?.will_renew),
    },
  };
}

function iosIsActive(row: { plan: string; member_until: string | null } | null, now: number): boolean {
  if (!row || row.plan !== "member") return false;
  const end = untilSeconds(row.member_until);
  return end !== null && end > now;
}

async function accountByAppleToken(db: D1Database, token: string): Promise<AccountRow | null> {
  const trimmed = token.trim();
  if (!trimmed) return null;
  return db.prepare(
    `SELECT ${ACCOUNT_COLUMNS} FROM accounts
      WHERE LOWER(id) = LOWER(?)
         OR (apple_account_token IS NOT NULL AND LOWER(apple_account_token) = LOWER(?))
      LIMIT 1`,
  ).bind(trimmed, trimmed).first<AccountRow>();
}

async function iosOwnerId(db: D1Database, original: string): Promise<string | null> {
  const row = await db.prepare(
    "SELECT account_id FROM entitlements WHERE platform = 'ios' AND original_transaction_id = ?",
  ).bind(original).first<{ account_id: string }>();
  return row?.account_id ?? null;
}

async function appleOriginalDeleted(db: D1Database, original: string): Promise<boolean> {
  const row = await db.prepare(
    "SELECT original_transaction_id FROM deleted_apple_transactions WHERE original_transaction_id = ?",
  ).bind(original).first<{ original_transaction_id: string }>();
  return Boolean(row);
}

class IosOriginalOwnedError extends Error {
  constructor() {
    super("entitlements_ios_original");
    this.name = "IosOriginalOwnedError";
  }
}

function storedAppleEnvironment(environment: string | null): "Sandbox" | "Production" {
  return environment === "Sandbox" || environment === "Xcode" ? "Sandbox" : "Production";
}

function iosViewEnvironment(request: Request): "Sandbox" | "Production" {
  const header = request.headers.get("X-Apple-Environment")?.trim() ?? "";
  return header === "Sandbox" || header === "Xcode" ? "Sandbox" : "Production";
}

function constraintText(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current; depth += 1) {
    if (current instanceof Error) {
      parts.push(current.name, current.message);
      current = (current as { cause?: unknown }).cause;
    } else {
      parts.push(String(current));
      break;
    }
  }
  return parts.join(" ");
}

function isIosOriginalConflict(error: unknown): boolean {
  const text = constraintText(error);
  return /unique constraint failed/i.test(text)
    && (/original_transaction_id/i.test(text) || /entitlements_ios_original/i.test(text));
}

function isIosEnvironmentKeyConflict(error: unknown): boolean {
  const text = constraintText(error);
  if (!/unique constraint failed/i.test(text)) return false;
  if (/original_transaction_id/i.test(text) || /entitlements_ios_original/i.test(text)) return false;
  return /account_id/i.test(text) && /platform/i.test(text) && /environment/i.test(text);
}

const IOS_ENVIRONMENT_ROW_SQL =
  "SELECT account_id FROM entitlements WHERE account_id = ? AND platform = 'ios' AND environment = ?";

const MEMBERSHIP_NEWER_SQL = `(
         entitlements.event_at IS NULL
         OR entitlements.event_at < excluded.event_at
         OR (entitlements.event_at = excluded.event_at AND COALESCE(entitlements.event_id, '') < excluded.event_id)
       )`;

const RENEWAL_FROM_MEMBERSHIP_SQL = `(
         excluded.will_renew IS NOT NULL AND (
           entitlements.renewal_event_at IS NULL
           OR entitlements.renewal_event_at < excluded.event_at
           OR (entitlements.renewal_event_at = excluded.event_at AND COALESCE(entitlements.renewal_event_id, '') < excluded.event_id)
         )
       )`;

async function saveIosEntitlement(
  db: D1Database,
  accountId: string,
  plan: "free" | "member",
  memberUntil: string | null,
  willRenew: number | null,
  original: string,
  eventAt: number,
  eventID: string,
  environment: string | null,
  now: number,
): Promise<void> {
  const storedEnvironment = storedAppleEnvironment(environment);
  const renewalAt = willRenew === null ? null : eventAt;
  const renewalId = willRenew === null ? null : eventID;
  try {
    await db.prepare(
      `INSERT INTO entitlements (
         account_id, platform, environment, source, plan, member_until, will_renew,
         original_transaction_id, event_at, event_id, renewal_event_at, renewal_event_id, updated_at
       ) VALUES (?, 'ios', ?, 'apple', ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(account_id, platform, environment) DO UPDATE SET
         source = CASE WHEN ${MEMBERSHIP_NEWER_SQL} THEN excluded.source ELSE entitlements.source END,
         plan = CASE WHEN ${MEMBERSHIP_NEWER_SQL} THEN excluded.plan ELSE entitlements.plan END,
         member_until = CASE WHEN ${MEMBERSHIP_NEWER_SQL} THEN excluded.member_until ELSE entitlements.member_until END,
         original_transaction_id = CASE WHEN ${MEMBERSHIP_NEWER_SQL} THEN excluded.original_transaction_id ELSE entitlements.original_transaction_id END,
         event_at = CASE WHEN ${MEMBERSHIP_NEWER_SQL} THEN excluded.event_at ELSE entitlements.event_at END,
         event_id = CASE WHEN ${MEMBERSHIP_NEWER_SQL} THEN excluded.event_id ELSE entitlements.event_id END,
         will_renew = CASE WHEN ${RENEWAL_FROM_MEMBERSHIP_SQL} THEN excluded.will_renew ELSE entitlements.will_renew END,
         renewal_event_at = CASE WHEN ${RENEWAL_FROM_MEMBERSHIP_SQL} THEN excluded.event_at ELSE entitlements.renewal_event_at END,
         renewal_event_id = CASE WHEN ${RENEWAL_FROM_MEMBERSHIP_SQL} THEN excluded.event_id ELSE entitlements.renewal_event_id END,
         updated_at = CASE WHEN ${MEMBERSHIP_NEWER_SQL} OR ${RENEWAL_FROM_MEMBERSHIP_SQL} THEN excluded.updated_at ELSE entitlements.updated_at END
       WHERE ${MEMBERSHIP_NEWER_SQL} OR ${RENEWAL_FROM_MEMBERSHIP_SQL}`,
    ).bind(accountId, storedEnvironment, plan, memberUntil, willRenew, original, eventAt, eventID, renewalAt, renewalId, now).run();
  } catch (error) {
    if (isIosOriginalConflict(error) || isIosEnvironmentKeyConflict(error)) throw new IosOriginalOwnedError();
    throw error;
  }
  // Apple transaction or notification renewing the membership stops a pending cloud purge.
  if (plan === "member") await releasePurgeClaim(db, accountId);
}

async function touchIosRenewal(
  db: D1Database,
  accountId: string,
  willRenew: number,
  original: string,
  eventAt: number,
  eventID: string,
  environment: string | null,
  now: number,
): Promise<void> {
  const storedEnvironment = storedAppleEnvironment(environment);
  const renewSql = `UPDATE entitlements
          SET will_renew = ?, renewal_event_at = ?, renewal_event_id = ?
        WHERE account_id = ? AND platform = 'ios' AND environment = ?
          AND (renewal_event_at IS NULL OR renewal_event_at < ?
               OR (renewal_event_at = ? AND COALESCE(renewal_event_id, '') < ?))`;
  const renewBind = [willRenew, eventAt, eventID, accountId, storedEnvironment, eventAt, eventAt, eventID] as const;
  try {
    const updated = await db.prepare(renewSql).bind(...renewBind).run();
    if ((updated.meta.changes ?? 0) === 1) return;
    const existing = await db.prepare(IOS_ENVIRONMENT_ROW_SQL)
      .bind(accountId, storedEnvironment).first<{ account_id: string }>();
    if (existing) return;
    // No membership row yet. Keep event_at NULL so a later SUBSCRIBED or
    // DID_RENEW, even one signed earlier, can still write the high-water.
    await logWebhook(db, eventID, "apple_renewal_status_pending", JSON.stringify({ original, will_renew: willRenew }), now);
    await db.prepare(
      `INSERT INTO entitlements (
         account_id, platform, environment, source, plan, member_until, will_renew,
         original_transaction_id, event_at, event_id,
         renewal_event_at, renewal_event_id, updated_at
       ) VALUES (?, 'ios', ?, 'apple', 'free', NULL, ?, ?, NULL, NULL, ?, ?, ?)
       ON CONFLICT(account_id, platform, environment) DO UPDATE SET
         will_renew = excluded.will_renew,
         renewal_event_at = excluded.renewal_event_at,
         renewal_event_id = excluded.renewal_event_id
       WHERE entitlements.renewal_event_at IS NULL
          OR entitlements.renewal_event_at < excluded.renewal_event_at
          OR (entitlements.renewal_event_at = excluded.renewal_event_at
              AND COALESCE(entitlements.renewal_event_id, '') < excluded.renewal_event_id)`,
    ).bind(accountId, storedEnvironment, willRenew, original, eventAt, eventID, now).run();
  } catch (error) {
    if (isIosOriginalConflict(error)) throw new IosOriginalOwnedError();
    if (isIosEnvironmentKeyConflict(error)) {
      await logWebhook(db, eventID, "apple_ios_environment_conflict", JSON.stringify({ original, will_renew: willRenew }), now);
      await db.prepare(renewSql).bind(...renewBind).run();
      return;
    }
    throw error;
  }
}

async function recordAppleNotification(db: D1Database, uuid: string, type: string, signedDate: number, now: number): Promise<void> {
  await db.prepare(
    `INSERT OR IGNORE INTO apple_notifications (notification_uuid, notification_type, signed_date, received_at)
     VALUES (?, ?, ?, ?)`,
  ).bind(uuid, type, signedDate, now).run();
}

async function currentMe(db: D1Database, account: AccountRow, now: number, origin: string, request: Request): Promise<Response> {
  const fresh = (await accountById(db, account.id)) ?? account;
  return json(await mePayload(db, fresh, now, iosViewEnvironment(request)), 200, origin);
}

async function appleTransaction(
  request: Request,
  env: Env,
  now: number,
  origin: string,
  services: WorkerServices,
): Promise<Response> {
  const session = await requireSession(request, env, now, origin);
  if (session instanceof Response) return session;
  // No new entitlement is recorded for an account that is being deleted.
  if (await accountDeleting(env.DB, session.account.id)) return json({ error: "account_deleting" }, 409, origin);
  const parsed = await readAppleJson(request);
  if (parsed === "too_large") return json({ error: "payload_too_large" }, 413, origin);
  const body = parsed;
  const signed = typeof body?.signed_transaction === "string" ? body.signed_transaction.trim() : "";
  if (!signed) return json({ error: "apple_signature_invalid" }, 400, origin);
  let payload: Record<string, unknown>;
  try {
    payload = (await verifyAppleSignedPayload(signed, appleVerifyOptions(env, now, services, true))).payload;
  } catch (error) {
    if (error instanceof AppleVerifyError) return json({ error: error.code }, 400, origin);
    throw error;
  }
  const productId = stringValue(payload.productId).trim();
  if (!APPLE_IOS_MEMBER_PRODUCTS.has(productId)) return json({ error: "apple_product_unknown" }, 400, origin);
  const original = stringValue(payload.originalTransactionId).trim();
  const signedDate = millisValue(payload.signedDate);
  const transactionId = stringValue(payload.transactionId).trim() || original;
  if (!original || signedDate === null) return json({ error: "apple_signature_invalid" }, 400, origin);
  if (await appleOriginalDeleted(env.DB, original)) {
    await logWebhook(env.DB, transactionId, "apple_deleted_transaction", JSON.stringify({ original }), now);
    return currentMe(env.DB, session.account, now, origin, request);
  }
  const environment = appleEnvironment(payload);
  const ownerId = await iosOwnerId(env.DB, original);
  if (ownerId && ownerId !== session.account.id) return json({ error: "apple_transaction_owned" }, 409, origin);
  const appAccountToken = stringValue(payload.appAccountToken).trim();
  const boundToCurrent = ownerId === session.account.id;
  if (!appAccountToken) {
    if (!boundToCurrent) {
      await logWebhook(env.DB, transactionId, "apple_account_token_missing", JSON.stringify({ original }), now);
      return currentMe(env.DB, session.account, now, origin, request);
    }
  } else {
    const tokenAccount = await accountByAppleToken(env.DB, appAccountToken);
    if (tokenAccount && tokenAccount.id !== session.account.id) {
      return json({ error: "apple_transaction_owned" }, 409, origin);
    }
    if (!tokenAccount && !boundToCurrent) {
      await logWebhook(env.DB, transactionId, "apple_account_token_not_found", JSON.stringify({ appAccountToken, original }), now);
      return currentMe(env.DB, session.account, now, origin, request);
    }
  }
  const revocation = millisValue(payload.revocationDate);
  try {
    if (revocation !== null) {
      await saveIosEntitlement(env.DB, session.account.id, "free", isoFromMillis(now * 1000), 0, original, signedDate, transactionId, environment, now);
    } else {
      const expires = millisValue(payload.expiresDate);
      if (expires === null) {
        await logWebhook(env.DB, transactionId, "apple_missing_expires", JSON.stringify({ original }), now);
      } else {
        const member = Math.floor(expires / 1000) > now;
        await saveIosEntitlement(
          env.DB, session.account.id, member ? "member" : "free", isoFromMillis(expires), member ? 1 : 0,
          original, signedDate, transactionId, environment, now,
        );
      }
    }
  } catch (error) {
    if (error instanceof IosOriginalOwnedError) return json({ error: "apple_transaction_owned" }, 409, origin);
    throw error;
  }
  await noteAppleSandbox(env.DB, transactionId, environment, JSON.stringify({ original }), now);
  return currentMe(env.DB, session.account, now, origin, request);
}

async function appleNotification(
  request: Request,
  env: Env,
  now: number,
  origin: string,
  services: WorkerServices,
): Promise<Response> {
  const parsed = await readAppleJson(request);
  if (parsed === "too_large") return json({ error: "payload_too_large" }, 413, origin);
  const body = parsed;
  const signed = typeof body?.signedPayload === "string" ? body.signedPayload.trim() : "";
  if (!signed) return json({ error: "apple_signature_invalid" }, 400, origin);
  let payload: Record<string, unknown>;
  try {
    payload = (await verifyAppleSignedPayload(signed, appleVerifyOptions(env, now, services, true))).payload;
  } catch (error) {
    if (error instanceof AppleVerifyError) return json({ error: error.code }, 400, origin);
    throw error;
  }
  const notificationType = stringValue(payload.notificationType).trim();
  const notificationUUID = stringValue(payload.notificationUUID).trim();
  const signedDate = millisValue(payload.signedDate);
  if (!notificationType || !notificationUUID || signedDate === null) return json({ error: "apple_signature_invalid" }, 400, origin);
  const seen = await env.DB.prepare("SELECT notification_uuid FROM apple_notifications WHERE notification_uuid = ?")
    .bind(notificationUUID).first<{ notification_uuid: string }>();
  if (seen) return json({ ok: true, duplicate: true }, 200, origin);
  const data = asRecord(payload.data);
  const subtype = stringValue(payload.subtype);
  let transaction: Record<string, unknown> = {};
  let renewal: Record<string, unknown> = {};
  try {
    const signedTransaction = stringValue(data.signedTransactionInfo).trim();
    const signedRenewal = stringValue(data.signedRenewalInfo).trim();
    if (signedTransaction) {
      transaction = (await verifyAppleSignedPayload(signedTransaction, appleVerifyOptions(env, now, services, true))).payload;
    }
    if (signedRenewal) {
      renewal = (await verifyAppleSignedPayload(signedRenewal, appleVerifyOptions(env, now, services, false))).payload;
    }
  } catch (error) {
    if (error instanceof AppleVerifyError) return json({ error: error.code }, 400, origin);
    throw error;
  }
  const original = stringValue(transaction.originalTransactionId).trim() || stringValue(renewal.originalTransactionId).trim();
  if (!original) {
    await logWebhook(env.DB, notificationUUID, "apple_notification_missing_transaction", JSON.stringify({ notificationType }), now);
    await recordAppleNotification(env.DB, notificationUUID, notificationType, signedDate, now);
    return json({ ok: true }, 200, origin);
  }
  const productId = stringValue(transaction.productId).trim() || stringValue(renewal.productId).trim();
  if (!APPLE_IOS_MEMBER_PRODUCTS.has(productId)) {
    await logWebhook(env.DB, notificationUUID, "apple_product_unknown", JSON.stringify({ productId, original }), now);
    await recordAppleNotification(env.DB, notificationUUID, notificationType, signedDate, now);
    return json({ ok: true }, 200, origin);
  }
  const environment = appleEnvironment(transaction, renewal);
  const account = await resolveAppleNotificationAccount(env.DB, original, stringValue(transaction.appAccountToken), notificationUUID, now);
  try {
    if (account) {
      await applyAppleNotification(env.DB, account.id, notificationType, subtype, transaction, renewal, original, signedDate, notificationUUID, environment, now);
      await noteAppleSandbox(env.DB, notificationUUID, environment, JSON.stringify({ original, notificationType }), now);
    }
  } catch (error) {
    if (!(error instanceof IosOriginalOwnedError)) throw error;
    await logWebhook(env.DB, notificationUUID, "apple_transaction_owned", JSON.stringify({ original }), now);
  }
  await recordAppleNotification(env.DB, notificationUUID, notificationType, signedDate, now);
  return json({ ok: true }, 200, origin);
}

async function resolveAppleNotificationAccount(
  db: D1Database,
  original: string,
  appAccountToken: string,
  eventID: string,
  now: number,
): Promise<AccountRow | null> {
  if (await appleOriginalDeleted(db, original)) {
    await logWebhook(db, eventID, "apple_deleted_transaction", JSON.stringify({ original }), now);
    return null;
  }
  const ownerId = await iosOwnerId(db, original);
  const token = appAccountToken.trim();
  const tokenAccount = token ? await accountByAppleToken(db, token) : null;
  if (ownerId) {
    const owner = await accountById(db, ownerId);
    if (tokenAccount && owner && tokenAccount.id !== owner.id) {
      await logWebhook(db, eventID, "apple_transaction_not_transferred", JSON.stringify({
        original, token_account_id: tokenAccount.id, owner_account_id: owner.id,
      }), now);
    }
    if (owner) return owner;
  }
  if (!token) {
    await logWebhook(db, eventID, "apple_account_token_missing", JSON.stringify({ original }), now);
    return null;
  }
  if (!tokenAccount) {
    await logWebhook(db, eventID, "apple_account_token_not_found", JSON.stringify({ appAccountToken: token, original }), now);
    return null;
  }
  return tokenAccount;
}

async function applyAppleNotification(
  db: D1Database,
  accountId: string,
  notificationType: string,
  subtype: string,
  transaction: Record<string, unknown>,
  renewal: Record<string, unknown>,
  original: string,
  signedDate: number,
  notificationUUID: string,
  environment: string | null,
  now: number,
): Promise<void> {
  const renew = appleWillRenew(renewal.autoRenewStatus, subtype);
  if (notificationType === "SUBSCRIBED" || notificationType === "DID_RENEW") {
    const expires = millisValue(transaction.expiresDate);
    if (expires === null) {
      await logWebhook(db, notificationUUID, "apple_missing_expires", JSON.stringify({ notificationType, original }), now);
      return;
    }
    const member = Math.floor(expires / 1000) > now;
    await saveIosEntitlement(db, accountId, member ? "member" : "free", isoFromMillis(expires), renew ?? 1, original, signedDate, notificationUUID, environment, now);
    return;
  }
  if (notificationType === "DID_CHANGE_RENEWAL_STATUS") {
    if (renew === null) {
      await logWebhook(db, notificationUUID, "apple_renewal_status_missing", JSON.stringify({ original }), now);
      return;
    }
    await touchIosRenewal(db, accountId, renew, original, signedDate, notificationUUID, environment, now);
    return;
  }
  if (notificationType === "EXPIRED" || notificationType === "GRACE_PERIOD_EXPIRED") {
    const expires = millisValue(transaction.expiresDate);
    await saveIosEntitlement(db, accountId, "free", expires === null ? isoFromMillis(now * 1000) : isoFromMillis(expires), 0, original, signedDate, notificationUUID, environment, now);
    return;
  }
  if (notificationType === "DID_FAIL_TO_RENEW") {
    const expires = millisValue(transaction.expiresDate);
    const grace = millisValue(renewal.gracePeriodExpiresDate);
    const until = grace !== null && (expires === null || grace > expires) ? grace : expires;
    if (until === null) {
      if (renew !== null) await touchIosRenewal(db, accountId, renew, original, signedDate, notificationUUID, environment, now);
      else await logWebhook(db, notificationUUID, "apple_missing_expires", JSON.stringify({ notificationType, original }), now);
      return;
    }
    const member = Math.floor(until / 1000) > now;
    await saveIosEntitlement(db, accountId, member ? "member" : "free", isoFromMillis(until), renew, original, signedDate, notificationUUID, environment, now);
    return;
  }
  if (notificationType === "REFUND" || notificationType === "REVOKE") {
    await saveIosEntitlement(db, accountId, "free", isoFromMillis(now * 1000), 0, original, signedDate, notificationUUID, environment, now);
    return;
  }
  await logWebhook(db, notificationUUID, "apple_notification_ignored", JSON.stringify({ notificationType, original }), now);
}
