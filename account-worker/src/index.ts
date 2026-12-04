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
  customTicketId,
  emailOf,
  eventId,
  firstPriceId,
  occurredAtSeconds,
  periodEndsAt,
  planForPrice,
  priceIdOf,
  paddleSubscriptionBills,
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
import { LogCloudNotifier, handleCloud, restoreStoppedPurges, runCloudMaintenance, type CloudNotifier, type MaintenanceResult } from "./cloud";
import {
  accountDeleting,
  accountPrefixEmpty,
  chunks,
  cloudRowDeletes,
  purgeAccountObjects,
  abortPurgeStatement,
  cloudAccessFrom,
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
  // Production hands work that may outlive the response to ctx.waitUntil. Tests leave it unset and the work is awaited.
  defer?: (task: Promise<unknown>) => void;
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
  cancel_scheduled: number;
};

type SessionContext = {
  account: AccountRow;
  tokenHash: string;
};

type RequestBody = Record<string, unknown>;

export default {
  // Production trusts only the embedded Apple Root CA - G3. Do not pass appleRootDer.
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handleRequest(request, env, undefined, { defer: (task) => ctx.waitUntil(task) });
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
    if (request.method === "GET" && path === "/me") return me(request, env, now, origin, services);
    if (request.method === "POST" && path === "/usage/consume") return consume(request, env, now, origin);
    if (request.method === "POST" && path === "/usage/reconcile") return reconcile(request, env, now, origin);
    if (request.method === "POST" && path === "/billing/checkout") return checkout(request, env, now, origin);
    if (request.method === "POST" && path === "/billing/checkout/redeem") return redeemCheckout(request, env, now, origin);
    if (request.method === "GET" && path === "/billing/portal") return portal(request, env, now, origin, services);
    // Membership writes abort any cloud cleanup in their own batch; the trash then goes back (revision 19).
    if (request.method === "POST" && path === "/paddle/webhook") return afterMembershipWrite(paddleWebhook(request, env, now, origin, services), env, now, services);
    if (request.method === "POST" && path === "/apple/transactions") return afterMembershipWrite(appleTransaction(request, env, now, origin, services), env, now, services);
    if (request.method === "POST" && path === "/apple/notifications") return afterMembershipWrite(appleNotification(request, env, now, origin, services), env, now, services);
    if (request.method === "DELETE" && path === "/account") return deleteAccount(request, env, now, origin, services);
    return json({ error: "not_found" }, 404, origin);
  } catch (error) {
    console.error(redactSecrets(JSON.stringify({ kind: "unhandled", error: String(error) })));
    return json({ error: "server_error" }, 500, origin);
  }
}

/**
 * Revision 19: after a membership route has answered, moves trashed objects
 * back for every account whose cleanup is now stopped. Failures are logged;
 * the cron retries each run.
 */
async function afterMembershipWrite(response: Promise<Response>, env: Env, now: number, services: WorkerServices): Promise<Response> {
  const done = await response;
  await scheduleRestore(env, now, services);
  return done;
}

function scheduleRestore(env: Env, now: number, services: WorkerServices): Promise<void> | void {
  const bucket = env.SCROLL_CLOUD;
  if (!bucket) return;
  const task = restoreStoppedPurges(env.DB, bucket, now, 3).then(() => undefined, (error: unknown) => {
    console.error(JSON.stringify({ kind: "cloud_restore_failed", error: String(error) }));
  });
  if (services.defer) services.defer(task);
  else return task;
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

async function me(request: Request, env: Env, now: number, origin: string, services: WorkerServices): Promise<Response> {
  const session = await requireSession(request, env, now, origin);
  if (session instanceof Response) return session;
  const account = await accountById(env.DB, session.account.id);
  if (!account) return json({ error: "unauthorized" }, 401, origin);
  if (await abortPurgeIfRetained(env.DB, account.id, now)) await scheduleRestore(env, now, services);
  return json(await mePayload(env.DB, account, now, iosViewEnvironment(request)), 200, origin);
}

/**
 * /me saw the account's cloud still kept (member, or within cloud_retain_until
 * plus the grace): a cron purge claim, or a purge already deleting, stops.
 */
async function abortPurgeIfRetained(db: D1Database, accountId: string, now: number): Promise<boolean> {
  const mark = await db.prepare(
    "SELECT 1 AS marked FROM cloud_accounts WHERE account_id = ? AND (purge_claimed_at IS NOT NULL OR purge_started_at IS NOT NULL)",
  ).bind(accountId).first();
  if (!mark) return false;
  if (cloudAccessFrom(await cloudMembership(db, accountId, now), now).state === "none") return false;
  await abortPurgeStatement(db, accountId, now).run();
  return true;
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

/** cloudMembership for many accounts: three queries per 50 accounts. */
async function cloudMembershipMany(db: D1Database, accountIds: string[], now: number): Promise<Map<string, MembershipSnapshot | null>> {
  const result = new Map<string, MembershipSnapshot | null>();
  for (const part of chunks([...new Set(accountIds)], 50)) {
    const placeholders = part.map(() => "?").join(", ");
    const accounts = await db.prepare(`SELECT ${ACCOUNT_COLUMNS}, cloud_retain_until FROM accounts WHERE id IN (${placeholders})`)
      .bind(...part).all<AccountRow & { cloud_retain_until: number | null }>();
    const ios = await db.prepare(
      `SELECT account_id, plan, member_until FROM entitlements WHERE platform = 'ios' AND account_id IN (${placeholders})`,
    ).bind(...part).all<{ account_id: string; plan: string; member_until: string | null }>();
    // Recomputed here too, not taken from the account row alone: every Paddle
    // subscription counts on its own until its period ends.
    const paddleRows = await db.prepare(
      `SELECT account_id, current_period_ends_at FROM subscriptions WHERE source = 'paddle' AND account_id IN (${placeholders})`,
    ).bind(...part).all<{ account_id: string; current_period_ends_at: string | null }>();
    for (const id of part) result.set(id, null);
    for (const account of accounts.results) {
      const rows = ios.results.filter((row) => row.account_id === account.id);
      const paddleEnds = paddleRows.results.filter((row) => row.account_id === account.id)
        .map((row) => untilSeconds(row.current_period_ends_at)).filter((value): value is number => value !== null);
      const active = membershipIsActive(account, now) || paddleEnds.some((end) => end > now)
        || rows.some((row) => iosIsActive(row, now));
      // cloud_retain_until (revision 18) holds every end ever written, so a
      // write that moved an end earlier never brings the cleanup forward.
      const ends = [untilSeconds(account.member_until), ...paddleEnds, ...rows.map((row) => untilSeconds(row.member_until)),
        account.cloud_retain_until]
        .filter((value): value is number => value !== null && value > 0);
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
  // ticket_id goes into the Paddle checkout's custom_data; the webhook finds
  // this ticket by it and by nothing else.
  const ticketId = crypto.randomUUID();
  const customDataValue = { account_id: session.account.id, ticket_id: ticketId };
  const customData = JSON.stringify(customDataValue);
  // The deleting check is part of the insert, so a deletion mark written after the check above still stops it.
  const issued = await env.DB.prepare(
    `INSERT INTO checkout_tickets (ticket_hash, account_id, price_id, plan, custom_data, expires_at, created_at, ticket_id)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8 WHERE NOT ${accountDeletingSql("?2")}`,
  ).bind(ticketHash, session.account.id, priceId, plan, customData, now + CHECKOUT_TTL_SECONDS, now, ticketId).run();
  if ((issued.meta.changes ?? 0) !== 1) return json({ error: "account_deleting" }, 409, origin);
  return json({
    ticket,
    price_id: priceId,
    plan,
    custom_data: customDataValue,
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
  if (await accountDeleting(env.DB, session.account.id)) return json({ error: "account_deleting" }, 409, origin);
  const customerId = await portalCustomerId(env.DB, session.account.id);
  if (!customerId) return json({ error: "subscription_not_found" }, 409, origin);
  try {
    return json({ url: await paddleClientFor(env, services).createPortal(customerId) }, 200, origin);
  } catch (error) {
    console.error(JSON.stringify({ kind: "portal_failed", error: String(error) }));
    return json({ error: "billing_unavailable" }, 502, origin);
  }
}

/**
 * The customer id whose billing portal this account may open: from a hard
 * subscription row of the account, listed in account_paddle_customers under
 * this account alone (a deleted account's kept row counts as another
 * account), on no other account (account row or subscription row),
 * and with no open hard_conflict on any subscription of that customer id. The
 * portal shows every subscription of a customer, so any doubt about one of
 * them closes it.
 */
async function portalCustomerId(db: D1Database, accountId: string): Promise<string | null> {
  const row = await db.prepare(
    `SELECT s.paddle_customer_id FROM subscriptions s
      WHERE s.account_id = ?1 AND s.source = 'paddle' AND s.attribution = 'hard' AND s.paddle_customer_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM subscriptions o
                         WHERE o.source = 'paddle' AND o.paddle_customer_id = s.paddle_customer_id AND o.account_id <> ?1)
        AND NOT EXISTS (SELECT 1 FROM accounts a WHERE a.paddle_customer_id = s.paddle_customer_id AND a.id <> ?1)
        AND NOT EXISTS (SELECT 1 FROM account_paddle_customers p
                         WHERE p.customer_id = s.paddle_customer_id AND p.account_id <> ?1)
        AND NOT EXISTS (SELECT 1 FROM subscriptions c
                         WHERE c.source = 'paddle' AND c.paddle_customer_id = s.paddle_customer_id
                           AND ${openHardConflictSql("c.id")})
        AND NOT EXISTS (SELECT 1 FROM paddle_unattributed u
                         WHERE u.customer_id = s.paddle_customer_id
                           AND COALESCE(u.reason, '') = 'hard_conflict' AND u.resolved_at IS NULL)
      ORDER BY s.occurred_at DESC LIMIT 1`,
  ).bind(accountId).first<{ paddle_customer_id: string }>();
  return row?.paddle_customer_id ?? null;
}

/** A subscription id with a hard_conflict entry no person has resolved yet. */
function openHardConflictSql(subscriptionIdExpr: string): string {
  return `EXISTS (SELECT 1 FROM paddle_unattributed
                   WHERE subscription_id = ${subscriptionIdExpr}
                     AND COALESCE(reason, '') = 'hard_conflict' AND resolved_at IS NULL)`;
}

/**
 * Local reasons that stop an account deletion mark, checked in the mark
 * statement itself: a Paddle subscription row of the account that is not
 * canceled and was written at or after `since` (the moment the deletion asked
 * Paddle, so Paddle's answer may not cover it), or a row in open
 * hard_conflict. A transaction-only row is not a subscription. Older rows do
 * not decide anything: Paddle's live answer does (paddleStillBills).
 */
function paddleChangedSinceSql(accountIdExpr: string, sinceExpr: string): string {
  return `EXISTS (SELECT 1 FROM subscriptions
                   WHERE account_id = ${accountIdExpr} AND source = 'paddle'
                     AND ((COALESCE(status, '') <> 'canceled' AND updated_at >= ${sinceExpr}
                           AND substr(id, 1, 4) <> 'txn_')
                          OR ${openHardConflictSql("subscriptions.id")}))`;
}

/** A redeemed checkout of the account no subscription has been bound to yet, created after `sinceExpr`. */
function checkoutPendingSql(accountIdExpr: string, sinceExpr: string): string {
  return `EXISTS (SELECT 1 FROM checkout_tickets
                   WHERE account_id = ${accountIdExpr} AND used_at IS NOT NULL AND redeemed_source IS NOT NULL
                     AND subscription_id IS NULL AND created_at > ${sinceExpr})`;
}

/** A redeemed, unbound checkout younger than this stops account deletion: the payment may still be on its way. */
const CHECKOUT_PENDING_SECONDS = 24 * 60 * 60;

type PaddleLiveAnswer = "clear" | "billing" | "unavailable";

/**
 * Asks Paddle whether any subscription tied to the account can still bill:
 * the subscriptions of every customer id the account was ever seen with
 * (account_paddle_customers, the account row, its subscription rows), and,
 * one GET each, every subscription id the account knows (its subscription
 * rows and the subscriptions its checkout tickets were bound to). Paddle can
 * move a subscription to a new customer id before any webhook says so; the
 * GET by id still finds it. Billing: active, trialing, past_due or paused
 * without a scheduled cancel. Any failed call is "unavailable", never "clear".
 */
async function paddleStillBills(db: D1Database, client: PaddleClient, accountId: string): Promise<PaddleLiveAnswer> {
  const customers = (await db.prepare(
    `SELECT customer_id FROM account_paddle_customers WHERE account_id = ?1
     UNION SELECT paddle_customer_id FROM accounts WHERE id = ?1 AND paddle_customer_id IS NOT NULL
     UNION SELECT paddle_customer_id FROM subscriptions
            WHERE account_id = ?1 AND source = 'paddle' AND paddle_customer_id IS NOT NULL`,
  ).bind(accountId).all<{ customer_id: string }>()).results.map((row) => row.customer_id);
  const known = (await db.prepare(
    `SELECT id FROM (
       SELECT id FROM subscriptions WHERE account_id = ?1 AND source = 'paddle'
       UNION SELECT subscription_id AS id FROM checkout_tickets WHERE account_id = ?1 AND subscription_id IS NOT NULL
     ) WHERE substr(id, 1, 4) <> 'txn_' AND substr(id, 1, 12) <> 'transaction:' ORDER BY id`,
  ).bind(accountId).all<{ id: string }>()).results.map((row) => row.id);
  try {
    const found = customers.length ? await client.listSubscriptions({ customerIds: customers }) : [];
    if (found.some(paddleSubscriptionBills)) return "billing";
    for (const id of known) {
      if (paddleSubscriptionBills(await client.getSubscription(id))) return "billing";
    }
    return "clear";
  } catch (error) {
    console.error(JSON.stringify({ kind: "paddle_subscription_list_failed", error: String(error) }));
    return "unavailable";
  }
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
 * one D1 batch with the event record, under the guard.
 */
type PaddleOutcome =
  | { kind: "retry" }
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

/**
 * Decides what a Paddle event does, reading only; every write is returned as
 * one batch. Any branch that answers 503 writes nothing. Nothing here ever
 * cancels a Paddle subscription.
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
  const plan = planForPrice(env, priceId);
  if (!plan) {
    return write(logStatement(db, eventID, "unknown_price", JSON.stringify({ eventType, priceId }), now));
  }
  const existingSubscription = await db.prepare(
    `SELECT id, account_id, paddle_customer_id, price_id, status, current_period_ends_at, occurred_at, event_id, attribution,
            updated_at, cancel_scheduled
       FROM subscriptions WHERE id = ? AND source = 'paddle'`,
  ).bind(subscriptionId).first<SubscriptionRow>();
  const claimed = customAccountId(data);
  const unattributed = (reason: string, customerId: string | null, email: string | null): PaddleOutcome =>
    write(...unattributedStatements(db, eventID, eventType, data, subscriptionId, customerId, email, priceId, now, reason));
  if (claimed && !existingSubscription && !(await accountById(db, claimed))) {
    // custom_data names an account that does not exist (deleted, or never
    // was). Nothing is written to any account and the subscription is never
    // handed to another account by email; it waits for a person.
    console.error(JSON.stringify({ kind: "paddle_event_for_missing_account", event_id: eventID, subscriptionId }));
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
  // Only a real subscription id can be bound to a ticket: a transaction event
  // without subscription_id proves nothing about a subscription.
  const realSubscriptionId = eventType.startsWith("subscription.") ? stringValue(data.id) : stringValue(data.subscription_id);
  const ticketProof = realSubscriptionId === subscriptionId
    ? await checkoutTicketProof(db, claimed, customTicketId(data), subscriptionId)
    : null;
  const verifiedCustomAccountId = ticketProof?.accountId ?? null;
  const owner = await paddleAccountOwner(db, existingSubscription, verifiedCustomAccountId, customerId, email);
  if (owner.kind === "conflict") {
    return paddleRetry(eventID, "customer_owner_conflict", { eventType, subscriptionId, customerId, reason: owner.reason });
  }
  const account = owner.kind === "account" ? owner.account : null;
  if (!account) {
    // A subscription of this product (its price matched) that no account has
    // and no account could take: no subscription row, no named account, no
    // account under its email and no account bound to its customer id. It is
    // recorded for a person to check (refund or bind) and answers 200.
    // Without an email (customer lookup failed) nothing is known yet: 503.
    if (!existingSubscription && !claimed && email && !(await accountEmailTaken(db, email))
        && !(customerId && (await customerAccountIds(db, customerId)).length > 0)) {
      return unattributed("no_account", customerId, email);
    }
    return paddleRetry(eventID, "account_not_found", { eventType, subscriptionId });
  }
  // Paddle's immediate cancel can carry no billing period: the subscription
  // ended when it was canceled.
  const endsAt = periodEndsAt(data)
    ?? (eventType === "subscription.canceled" ? canceledAt(data, occurred) : null);
  if (!endsAt) return paddleRetry(eventID, "missing_billing_period", { eventType });
  const endSeconds = Math.floor(Date.parse(endsAt) / 1000);
  if (!Number.isFinite(endSeconds)) return paddleRetry(eventID, "invalid_billing_period", { eventType, endsAt });
  // Hard: a redeemed ticket of this account bound to this subscription (or
  // free and bound by this event), or the subscription row was itself
  // established that way. custom_data alone, a customer id or an email only
  // infer the owner.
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
    // A deleting account gets no writes. The subscription waits for a person.
    console.error(JSON.stringify({ kind: "paddle_event_for_deleting_account", event_id: eventID, subscriptionId, hard }));
    return unattributed("account_deleting", customerId, email);
  }
  const existing = existingSubscription;
  const isTransactionEvent = eventType.startsWith("transaction.");
  const status = isTransactionEvent
    ? existing?.status ?? "active"
    : stringValue(data.status)
      || (eventType.startsWith("subscription.") ? eventType.slice("subscription.".length) : "")
      || "completed";
  // Only a subscription event carries scheduled_change; a transaction event keeps what the row has.
  const cancelScheduled = isTransactionEvent
    ? existing?.cancel_scheduled ?? 0
    : stringValue(asRecord(data.scheduled_change).action) === "cancel" ? 1 : 0;
  // The row as it will be. Status, price and period follow the newest event.
  // The owner does not depend on event order: a hard owner never changes,
  // hard evidence upgrades an inferred row (even from an event older than the
  // row), and an inferred row keeps its owner otherwise.
  const newer = !existing || occurred > existing.occurred_at
    || (occurred === existing.occurred_at && eventID > (existing.event_id ?? ""));
  const rowAccount = existing && existing.attribution === "hard" ? existing.account_id
    : !existing || hard ? account.id : existing.account_id;
  const rowAttribution = existing?.attribution === "hard" || hard ? "hard" : "inferred";
  // A subscription has one Paddle customer: the row takes the event's customer
  // id and never loses one (no NULL is written over it). A customer id shared
  // with another account is not hidden; account_paddle_customers lists every
  // account it was seen on, and the portal stays closed for all of them.
  const rowCustomer = existing
    ? (newer ? customerId ?? existing.paddle_customer_id : existing.paddle_customer_id ?? customerId)
    : customerId ?? account.paddle_customer_id;
  const accountCustomer = customerId && (!account.paddle_customer_id || verifiedCustomAccountId === account.id)
    ? customerId
    : null;
  // What this decision was read from. Checked again inside the batch.
  guard.add("EXISTS (SELECT 1 FROM accounts WHERE id = ?)", account.id)
    .add(`NOT ${accountDeletingSql("?")}`, account.id);
  if (existing) {
    guard.add(
      `EXISTS (SELECT 1 FROM subscriptions WHERE id = ? AND source = 'paddle' AND account_id = ? AND attribution = ?
                  AND paddle_customer_id IS ? AND price_id IS ? AND status IS ? AND current_period_ends_at IS ?
                  AND occurred_at IS ? AND event_id IS ? AND updated_at IS ? AND cancel_scheduled IS ?)`,
      existing.id, existing.account_id, existing.attribution, existing.paddle_customer_id, existing.price_id, existing.status,
      existing.current_period_ends_at, existing.occurred_at, existing.event_id, existing.updated_at, existing.cancel_scheduled,
    );
  } else {
    guard.add("NOT EXISTS (SELECT 1 FROM subscriptions WHERE id = ?)", subscriptionId);
  }
  if (customerId) {
    // Only added, never changed: every account a customer id was seen on.
    for (const owner of new Set([account.id, rowAccount])) {
      statements.push(db.prepare(
        "INSERT OR IGNORE INTO account_paddle_customers (account_id, customer_id, first_seen_at) VALUES (?, ?, ?)",
      ).bind(owner, customerId, now));
    }
  }
  if (ticketProof?.bindTicket && ticketProof.accountId === account.id && rowAccount === account.id) {
    // The first event this ticket proves binds it to this subscription; from
    // then on it proves no other. Checked again in the batch, so two
    // subscriptions racing for one ticket cannot both take it.
    guard.add("EXISTS (SELECT 1 FROM checkout_tickets WHERE ticket_hash = ? AND subscription_id IS NULL)", ticketProof.bindTicket);
    statements.push(db.prepare("UPDATE checkout_tickets SET subscription_id = ? WHERE ticket_hash = ? AND subscription_id IS NULL")
      .bind(subscriptionId, ticketProof.bindTicket));
  }
  const keep = <T>(fresh: T, old: T | undefined): T => (newer || old === undefined ? fresh : old);
  statements.push(
    db.prepare(
      `INSERT INTO subscriptions
        (id, account_id, source, original_transaction_id, paddle_customer_id, price_id, status,
         current_period_ends_at, occurred_at, updated_at, event_id, attribution, cancel_scheduled)
       VALUES (?1, ?2, 'paddle', NULL, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
       ON CONFLICT(id) DO UPDATE SET
         account_id = excluded.account_id, paddle_customer_id = excluded.paddle_customer_id,
         price_id = excluded.price_id, status = excluded.status,
         current_period_ends_at = excluded.current_period_ends_at, occurred_at = excluded.occurred_at,
         updated_at = excluded.updated_at, event_id = excluded.event_id, attribution = excluded.attribution,
         cancel_scheduled = excluded.cancel_scheduled`,
    ).bind(subscriptionId, rowAccount, rowCustomer,
      keep(priceId, existing?.price_id), keep(status, existing?.status),
      keep(endsAt, existing?.current_period_ends_at), keep(occurred, existing?.occurred_at),
      now, keep<string | null>(eventID, existing?.event_id), rowAttribution,
      keep(cancelScheduled, existing?.cancel_scheduled)),
    // Cloud retention first, while the account row still holds its old end:
    // it only grows (an older account-level end with no subscription row is kept).
    ...[...new Set([account.id, rowAccount])].flatMap((owner) => paddleRetainStatements(db, owner)),
    // Membership is recomputed from every Paddle subscription row of the
    // account (this one just written): the latest end wins, so an event of
    // one subscription never cuts short another. Only the event bookkeeping
    // and the customer id follow event order.
    db.prepare(
      `UPDATE accounts
          SET member_until = ${PADDLE_MEMBER_UNTIL_SQL},
              plan = CASE WHEN ${PADDLE_MEMBER_END_SQL} > ?2 THEN 'member' ELSE 'free' END,
              membership_verified_at = ?2,
              paddle_customer_id = CASE WHEN ${ACCOUNT_EVENT_NEWER_SQL} THEN COALESCE(?5, paddle_customer_id) ELSE paddle_customer_id END,
              membership_event_id = CASE WHEN ${ACCOUNT_EVENT_NEWER_SQL} THEN ?4 ELSE membership_event_id END,
              membership_event_at = CASE WHEN ${ACCOUNT_EVENT_NEWER_SQL} THEN ?3 ELSE membership_event_at END,
              updated_at = ?2
        WHERE id = ?1`,
    ).bind(account.id, now, occurred, eventID, accountCustomer),
    clearUnattributedStatement(db, subscriptionId),
    db.prepare(
      `INSERT INTO entitlements (
         account_id, platform, environment, source, plan, member_until, will_renew,
         original_transaction_id, event_at, event_id, updated_at
       ) VALUES (?1, 'desktop', '', 'paddle',
                 CASE WHEN ${PADDLE_MEMBER_END_SQL} > ?7 THEN 'member' ELSE 'free' END, ${PADDLE_MEMBER_UNTIL_SQL},
                 ?4, NULL, ?5, ?6, ?7)
       ON CONFLICT(account_id, platform, environment) DO UPDATE SET
         source = excluded.source,
         plan = excluded.plan,
         member_until = excluded.member_until,
         will_renew = CASE WHEN ${ENTITLEMENT_EVENT_NEWER_SQL} THEN excluded.will_renew ELSE entitlements.will_renew END,
         event_id = CASE WHEN ${ENTITLEMENT_EVENT_NEWER_SQL} THEN excluded.event_id ELSE entitlements.event_id END,
         event_at = CASE WHEN ${ENTITLEMENT_EVENT_NEWER_SQL} THEN excluded.event_at ELSE entitlements.event_at END,
         updated_at = excluded.updated_at`,
    ).bind(account.id, null, null, paddleWillRenew(status), occurred, eventID, now),
    // Any membership write stops a cloud cleanup in the same batch; the cron decides again.
    ...[...new Set([account.id, rowAccount])].map((owner) => abortPurgeStatement(db, owner, now)),
  );
  return write();
}

/** SQL for a text timestamp column in unix seconds (NULL when not a time). */
const secondsSql = (column: string) => `CAST(strftime('%s', ${column}) AS INTEGER)`;

/**
 * Cloud retention, Paddle side (revision 18). Runs after the subscription row
 * is written and before the account end is recomputed: the MAX of the old
 * Paddle retention, the old account and desktop ends, and every Paddle
 * subscription row. Then merged into cloud_retain_until with MAX. Neither
 * value ever goes down here.
 */
function paddleRetainStatements(db: D1Database, accountId: string): D1PreparedStatement[] {
  return [
    db.prepare(`UPDATE accounts SET cloud_retain_paddle_until = NULLIF((SELECT MAX(COALESCE(value, 0)) FROM (
         SELECT accounts.cloud_retain_paddle_until AS value
         UNION ALL SELECT ${secondsSql("accounts.member_until")}
         UNION ALL SELECT ${secondsSql("e.member_until")} FROM entitlements e
           WHERE e.account_id = accounts.id AND e.platform = 'desktop'
         UNION ALL SELECT ${secondsSql("s.current_period_ends_at")} FROM subscriptions s
           WHERE s.account_id = accounts.id AND s.source = 'paddle')), 0)
       WHERE id = ?1`).bind(accountId),
    db.prepare(`UPDATE accounts SET cloud_retain_until = NULLIF(MAX(COALESCE(cloud_retain_until, 0), COALESCE(cloud_retain_paddle_until, 0)), 0)
       WHERE id = ?1`).bind(accountId),
  ];
}

/**
 * Cloud retention, Apple side. "extend" merges an end in with MAX. Only a
 * refund or revocation passes "recompute" (REFUND, REVOKE, or a transaction
 * carrying revocationDate): cloud_retain_until becomes the MAX of the Paddle
 * retention and every end still recorded, Apple rows as just written.
 */
type AppleRetain = { kind: "extend"; until: number } | { kind: "recompute" };

function appleRetainStatement(db: D1Database, accountId: string, retain: AppleRetain): D1PreparedStatement {
  if (retain.kind === "extend") {
    return db.prepare("UPDATE accounts SET cloud_retain_until = MAX(COALESCE(cloud_retain_until, 0), ?2) WHERE id = ?1")
      .bind(accountId, retain.until);
  }
  return db.prepare(`UPDATE accounts SET cloud_retain_until = NULLIF((SELECT MAX(COALESCE(value, 0)) FROM (
       SELECT accounts.cloud_retain_paddle_until AS value
       UNION ALL SELECT ${secondsSql("accounts.member_until")}
       UNION ALL SELECT ${secondsSql("e.member_until")} FROM entitlements e WHERE e.account_id = accounts.id
       UNION ALL SELECT ${secondsSql("s.current_period_ends_at")} FROM subscriptions s
         WHERE s.account_id = accounts.id AND s.source = 'paddle')), 0)
     WHERE id = ?1`).bind(accountId);
}

/** The later of an Apple expiry and the renewal's billing grace end, unix seconds. */
function appleRetainUntil(expiresMillis: number | null, renewal: Record<string, unknown>, now: number): AppleRetain {
  const grace = millisValue(renewal.gracePeriodExpiresDate);
  const ends = [expiresMillis, grace].filter((value): value is number => value !== null).map((value) => Math.floor(value / 1000));
  return { kind: "extend", until: ends.length > 0 ? Math.max(...ends) : now };
}

/**
 * The account's Paddle membership end, recomputed from its subscription rows
 * (?1 is the account id): each subscription counts on its own, the latest
 * current_period_ends_at wins. A canceled subscription's row ends when it
 * was canceled, so it only lowers the end when no other subscription runs.
 */
const PADDLE_MEMBER_UNTIL_SQL = `(SELECT current_period_ends_at FROM subscriptions
    WHERE account_id = ?1 AND source = 'paddle' AND strftime('%s', current_period_ends_at) IS NOT NULL
    ORDER BY CAST(strftime('%s', current_period_ends_at) AS INTEGER) DESC LIMIT 1)`;
/** PADDLE_MEMBER_UNTIL_SQL in unix seconds, 0 without any row. */
const PADDLE_MEMBER_END_SQL = `COALESCE(CAST(strftime('%s', ${PADDLE_MEMBER_UNTIL_SQL}) AS INTEGER), 0)`;
/** This event (?3 occurred_at, ?4 event id) is newer than the last one the account row recorded. */
const ACCOUNT_EVENT_NEWER_SQL = `(membership_event_at IS NULL OR membership_event_at < ?3
    OR (membership_event_at = ?3 AND COALESCE(membership_event_id, '') < ?4))`;
const ENTITLEMENT_EVENT_NEWER_SQL = `(entitlements.event_at IS NULL OR entitlements.event_at < excluded.event_at
    OR (entitlements.event_at = excluded.event_at AND COALESCE(entitlements.event_id, '') < excluded.event_id))`;

function paddleClientFor(env: Env, services: WorkerServices): PaddleClient {
  return services.paddleClient ?? new FetchPaddleClient(env.PADDLE_API_KEY || "", env.PADDLE_API_BASE || "https://api.paddle.com");
}

/**
 * Existing accounts a Paddle customer id is bound to: on the account, on one
 * of its subscriptions, or in account_paddle_customers.
 */
async function customerAccountIds(db: D1Database, customerId: string): Promise<string[]> {
  const rows = (await db.prepare(
    `SELECT id AS account_id FROM accounts WHERE paddle_customer_id = ?1
     UNION
     SELECT s.account_id FROM subscriptions s JOIN accounts a ON a.id = s.account_id
      WHERE s.source = 'paddle' AND s.paddle_customer_id = ?1
     UNION
     SELECT c.account_id FROM account_paddle_customers c JOIN accounts a ON a.id = c.account_id
      WHERE c.customer_id = ?1`,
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

/**
 * The subscription now has an account: no longer waiting for a person. An open hard_conflict entry stays: only a person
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

async function accountEmailTaken(db: D1Database, email: string): Promise<boolean> {
  return (await db.prepare("SELECT 1 AS taken FROM accounts WHERE email = ?").bind(email).first()) !== null;
}

/**
 * The redeemed checkout ticket custom_data.ticket_id names, when it belongs to
 * the account custom_data names and is bound to this subscription or to none
 * yet (bindTicket: the event binds it). Nothing else finds a ticket: no
 * ticket_id, no proof.
 */
async function checkoutTicketProof(
  db: D1Database,
  customAccountID: string | null,
  ticketId: string | null,
  subscriptionId: string,
): Promise<{ accountId: string; bindTicket: string | null } | null> {
  if (!customAccountID || !ticketId) return null;
  const ticket = await db.prepare(
    `SELECT ticket_hash, account_id, subscription_id FROM checkout_tickets
      WHERE ticket_id = ? AND used_at IS NOT NULL AND redeemed_source IS NOT NULL`,
  ).bind(ticketId).first<{ ticket_hash: string; account_id: string; subscription_id: string | null }>();
  if (!ticket || ticket.account_id !== customAccountID) return null;
  if (ticket.subscription_id === subscriptionId) return { accountId: ticket.account_id, bindTicket: null };
  if (ticket.subscription_id === null) return { accountId: ticket.account_id, bindTicket: ticket.ticket_hash };
  return null;
}

/** When an immediately canceled subscription ended: canceled_at, else the event time. */
function canceledAt(data: Record<string, unknown>, occurred: number): string {
  const value = stringValue(data.canceled_at);
  return value && Number.isFinite(Date.parse(value)) ? value : isoFromMillis(occurred * 1000);
}

async function logWebhook(db: D1Database, eventIdValue: string, kind: string, detail: string, now: number): Promise<void> {
  await db.prepare("INSERT INTO webhook_logs (id, event_id, kind, detail, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), eventIdValue || null, kind, detail, now).run();
  console.warn(JSON.stringify({ kind, event_id: eventIdValue || undefined, detail }));
}

const SUBSCRIPTION_ACTIVE_MESSAGE = "请先在账单页取消订阅，再删除账户";

async function deleteAccount(request: Request, env: Env, now: number, origin: string, services: WorkerServices): Promise<Response> {
  const session = await requireSession(request, env, now, origin);
  if (session instanceof Response) return session;
  const accountId = session.account.id;
  // Order: refuse while a checkout is being paid or Paddle itself says a
  // subscription can still bill (the customer cancels it in the billing portal
  // first; the server never cancels it), mark the account as deleting (cloud
  // writes, purchases and webhook writes stop), empty R2 and check the prefix,
  // then remove every row. A retry after any failure resumes from the mark.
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
  const pendingSince = now - CHECKOUT_PENDING_SECONDS;
  if (cloud?.deleting_at === null || cloud?.deleting_at === undefined) {
    const blocked = await deletionBlock(env.DB, client, accountId, now);
    if (blocked) return deletionRefused(blocked, env, services, accountId, origin);
    // Asked Paddle at `now`. The mark checks again in the same statement: a
    // redeemed unbound checkout, or a subscription row written since `now`
    // (Paddle's answer may predate it), still stops it; once the mark is
    // written, webhooks write nothing to the account.
    let marked: number;
    try {
      marked = (await env.DB.prepare(
        `INSERT INTO cloud_accounts (account_id, quota_bytes, updated_at, deleting_at)
         SELECT ?1, NULL, ?2, ?2
          WHERE NOT ${paddleChangedSinceSql("?1", "?2")} AND NOT ${checkoutPendingSql("?1", "?3")}
         ON CONFLICT(account_id) DO UPDATE SET
           deleting_at = COALESCE(cloud_accounts.deleting_at, excluded.deleting_at),
           updated_at = excluded.updated_at`,
      ).bind(accountId, now, pendingSince).run()).meta.changes ?? 0;
    } catch (error) {
      console.error(JSON.stringify({ kind: "account_delete_mark_failed", error: String(error) }));
      return json({ error: "account_delete_failed" }, 502, origin);
    }
    if (marked !== 1) {
      const pending = await env.DB.prepare(`SELECT 1 AS pending WHERE ${checkoutPendingSql("?1", "?2")}`)
        .bind(accountId, pendingSince).first();
      return deletionRefused(pending ? "checkout_pending" : "subscription_active", env, services, accountId, origin);
    }
  }
  // A fresh mark was just checked against Paddle; a mark found from an
  // earlier request is checked again before anything is removed.
  const recheck = cloud?.deleting_at === null || cloud?.deleting_at === undefined ? null : client;
  const finished = await finishAccountDeletion(env.DB, env.SCROLL_CLOUD, { id: accountId, email: session.account.email }, now, recheck);
  if (!finished.ok) {
    if (finished.error === "subscription_active" || finished.error === "checkout_pending" || finished.error === "billing_unavailable") {
      return deletionRefused(finished.error, env, services, accountId, origin);
    }
    return json({ error: finished.error }, 502, origin);
  }
  return json({ ok: true, apple_subscription_active: finished.appleSubscriptionActive }, 200, origin);
}

type DeletionBlock = "subscription_active" | "checkout_pending" | "billing_unavailable";

/**
 * Why the account cannot be deleted yet, or null: a redeemed checkout no
 * subscription is bound to yet (under 24 hours old), a Paddle subscription
 * that Paddle says can still bill, Paddle not answering, or an open
 * hard_conflict on one of its rows.
 */
async function deletionBlock(db: D1Database, client: PaddleClient, accountId: string, now: number): Promise<DeletionBlock | null> {
  const local = await db.prepare(
    `SELECT ${checkoutPendingSql("?1", "?2")} AS pending,
            EXISTS (SELECT 1 FROM subscriptions WHERE account_id = ?1 AND source = 'paddle'
                     AND ${openHardConflictSql("subscriptions.id")}) AS conflict`,
  ).bind(accountId, now - CHECKOUT_PENDING_SECONDS).first<{ pending: number; conflict: number }>();
  if (Number(local?.pending ?? 0) === 1) return "checkout_pending";
  if (Number(local?.conflict ?? 0) === 1) return "subscription_active";
  const live = await paddleStillBills(db, client, accountId);
  if (live === "unavailable") return "billing_unavailable";
  return live === "billing" ? "subscription_active" : null;
}

const CHECKOUT_PENDING_MESSAGE = "付款正在处理，请稍后再试";

async function deletionRefused(
  reason: DeletionBlock,
  env: Env,
  services: WorkerServices,
  accountId: string,
  origin: string,
): Promise<Response> {
  if (reason === "checkout_pending") return json({ error: "checkout_pending", message: CHECKOUT_PENDING_MESSAGE }, 409, origin);
  if (reason === "billing_unavailable") return json({ error: "billing_unavailable" }, 503, origin);
  return subscriptionActive(env, services, accountId, origin);
}

/** 409 for a deletion while Paddle can still bill, with the billing portal when it may be opened. */
async function subscriptionActive(env: Env, services: WorkerServices, accountId: string, origin: string): Promise<Response> {
  const body: Record<string, unknown> = { error: "subscription_active", message: SUBSCRIPTION_ACTIVE_MESSAGE };
  const customerId = await portalCustomerId(env.DB, accountId);
  if (customerId) {
    try { body.portal_url = await paddleClientFor(env, services).createPortal(customerId); } catch (error) {
      console.error(JSON.stringify({ kind: "portal_failed", error: String(error) }));
    }
  }
  return json(body, 409, origin);
}

type DeletionOutcome = { ok: true; appleSubscriptionActive: boolean }
  | { ok: false; error: DeletionBlock | "cloud_delete_failed" | "account_delete_failed" };

/**
 * The steps of account deletion once the account is marked deleting: empty R2
 * and check the prefix, then remove every row in one D1 batch. Any failure
 * stops before the batch. With a Paddle client (a mark found from an earlier
 * request, or the cron) Paddle is asked again first and every deletionBlock
 * reason stops it; marks written before this rule existed are not finished
 * over a subscription that still bills. Without one (a mark just written over
 * a fresh check) only an open hard_conflict stops it. Used by DELETE /account
 * and by the cron that resumes deletions left in deleting for more than 24
 * hours. email is null when the accounts row is already gone; then only cloud
 * rows remain to remove.
 */
async function finishAccountDeletion(
  db: D1Database,
  bucket: R2Bucket | undefined,
  account: { id: string; email: string | null },
  now: number,
  paddle: PaddleClient | null,
): Promise<DeletionOutcome> {
  const accountId = account.id;
  if (paddle) {
    const blocked = await deletionBlock(db, paddle, accountId, now);
    if (blocked) return { ok: false, error: blocked };
  } else if (await db.prepare(
    `SELECT 1 AS conflict FROM subscriptions WHERE account_id = ? AND source = 'paddle' AND ${openHardConflictSql("subscriptions.id")}`,
  ).bind(accountId).first()) {
    return { ok: false, error: "subscription_active" };
  }
  if (bucket) {
    try {
      await purgeAccountObjects(bucket, accountId);
      if (!(await accountPrefixEmpty(bucket, accountId))) throw new Error("objects left under the account prefix");
    } catch (error) {
      console.error(JSON.stringify({ kind: "account_delete_cloud_failed", error: String(error) }));
      return { ok: false, error: "cloud_delete_failed" };
    }
  }
  const email = account.email;
  const iosRows = email === null ? [] : (await db.prepare(
    `SELECT plan, member_until, original_transaction_id FROM entitlements
      WHERE account_id = ? AND platform = 'ios'`,
  ).bind(accountId).all<{ plan: string; member_until: string | null; original_transaction_id: string | null }>()).results;
  const appleSubscriptionActive = iosRows.some((row) => row.plan === "member" && (untilSeconds(row.member_until) ?? 0) > now);
  const appleTombstones = iosRows.flatMap((row) => row.original_transaction_id ? [db.prepare(
    `INSERT OR REPLACE INTO deleted_apple_transactions (original_transaction_id, account_id, email, deleted_at)
     VALUES (?, ?, ?, ?)`,
  ).bind(row.original_transaction_id, accountId, email, now)] : []);
  const rowDeletes = [
    ...appleTombstones,
    ...cloudRowDeletes(db, accountId),
    db.prepare("DELETE FROM entitlements WHERE account_id = ?").bind(accountId),
    db.prepare("DELETE FROM reconcile_events WHERE account_id = ?").bind(accountId),
    db.prepare("DELETE FROM usage_events WHERE account_id = ?").bind(accountId),
    db.prepare("DELETE FROM usage_daily WHERE account_id = ?").bind(accountId),
    db.prepare("DELETE FROM checkout_tickets WHERE account_id = ?").bind(accountId),
    ...(email === null ? [] : [db.prepare("DELETE FROM auth_codes WHERE email = ?").bind(email)]),
    db.prepare("DELETE FROM subscriptions WHERE account_id = ?").bind(accountId),
    // Kept, marked: a customer id this account shared stays shared (see portalCustomerId).
    db.prepare("UPDATE account_paddle_customers SET account_deleted_at = ?2 WHERE account_id = ?1 AND account_deleted_at IS NULL")
      .bind(accountId, now),
    db.prepare("DELETE FROM sessions WHERE account_id = ?").bind(accountId),
    db.prepare("DELETE FROM accounts WHERE id = ?").bind(accountId),
  ];
  try { await db.batch(rowDeletes); } catch (error) {
    console.error(JSON.stringify({ kind: "account_delete_rows_failed", error: String(error) }));
    return { ok: false, error: "account_delete_failed" };
  }
  return { ok: true, appleSubscriptionActive };
}

/** Deletions left in deleting longer than this are finished by the cron. */
const DELETION_RESUME_AFTER_SECONDS = 24 * 60 * 60;

/** Cron hook: finishes one account stuck in deleting. Throws on failure so the run logs and skips it. */
async function resumeAccountDeletion(
  db: D1Database,
  bucket: R2Bucket,
  accountId: string,
  now: number,
  paddle: PaddleClient,
): Promise<void> {
  const account = await db.prepare("SELECT email FROM accounts WHERE id = ?").bind(accountId).first<{ email: string }>();
  const outcome = await finishAccountDeletion(db, bucket, { id: accountId, email: account?.email ?? null }, now, paddle);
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
  retain: AppleRetain,
): Promise<void> {
  const storedEnvironment = storedAppleEnvironment(environment);
  const renewalAt = willRenew === null ? null : eventAt;
  const renewalId = willRenew === null ? null : eventID;
  try {
    // One batch: the entitlement, the cloud retention, and stopping any cloud cleanup.
    await db.batch([db.prepare(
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
    ).bind(accountId, storedEnvironment, plan, memberUntil, willRenew, original, eventAt, eventID, renewalAt, renewalId, now),
      appleRetainStatement(db, accountId, retain),
      abortPurgeStatement(db, accountId, now),
    ]);
  } catch (error) {
    if (isIosOriginalConflict(error) || isIosEnvironmentKeyConflict(error)) throw new IosOriginalOwnedError();
    throw error;
  }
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
      await saveIosEntitlement(env.DB, session.account.id, "free", isoFromMillis(now * 1000), 0, original, signedDate, transactionId, environment, now,
        { kind: "recompute" });
    } else {
      const expires = millisValue(payload.expiresDate);
      if (expires === null) {
        await logWebhook(env.DB, transactionId, "apple_missing_expires", JSON.stringify({ original }), now);
      } else {
        const member = Math.floor(expires / 1000) > now;
        await saveIosEntitlement(
          env.DB, session.account.id, member ? "member" : "free", isoFromMillis(expires), member ? 1 : 0,
          original, signedDate, transactionId, environment, now, appleRetainUntil(expires, {}, now),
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
    await saveIosEntitlement(db, accountId, member ? "member" : "free", isoFromMillis(expires), renew ?? 1, original, signedDate, notificationUUID, environment, now,
      appleRetainUntil(expires, renewal, now));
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
    // Membership shows the real end; the cloud keeps the billing grace end it already holds.
    await saveIosEntitlement(db, accountId, "free", expires === null ? isoFromMillis(now * 1000) : isoFromMillis(expires), 0, original, signedDate, notificationUUID, environment, now,
      appleRetainUntil(expires, renewal, now));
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
    await saveIosEntitlement(db, accountId, member ? "member" : "free", isoFromMillis(until), renew, original, signedDate, notificationUUID, environment, now,
      appleRetainUntil(until, renewal, now));
    return;
  }
  if (notificationType === "REFUND" || notificationType === "REVOKE") {
    // The only Apple events that may shorten cloud retention.
    await saveIosEntitlement(db, accountId, "free", isoFromMillis(now * 1000), 0, original, signedDate, notificationUUID, environment, now,
      { kind: "recompute" });
    return;
  }
  await logWebhook(db, notificationUUID, "apple_notification_ignored", JSON.stringify({ notificationType, original }), now);
}
