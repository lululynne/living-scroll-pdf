import { bytesFromHex, constantTimeEqual, hmacSha256, sha256, base64url } from "./crypto";

export const PADDLE_SIGNATURE_MAX_SKEW_SECONDS = 5 * 60;

export type BillingPlan = "monthly" | "yearly";

export type PaddleCheckout = {
  priceId: string;
  customData: Record<string, string>;
};

/** A subscription as Paddle reports it right now. scheduledChange: scheduled_change.action, or null. */
export type PaddleSubscriptionState = { id: string; status: string; scheduledChange: string | null };

/** Filter for listSubscriptions: by customer ids or by subscription ids. */
export type PaddleSubscriptionFilter = { customerIds: string[] } | { subscriptionIds: string[] };

/** Statuses under which a Paddle subscription can still bill. */
export const PADDLE_BILLING_STATUSES = ["active", "trialing", "past_due", "paused"];

export interface PaddleClient {
  createPortal(customerId: string): Promise<string>;
  getCustomerEmail(customerId: string): Promise<string | null>;
  /** Every subscription matching the filter in a status that can still bill. Throws when Paddle cannot answer. */
  listSubscriptions(filter: PaddleSubscriptionFilter): Promise<PaddleSubscriptionState[]>;
  /** One subscription as Paddle reports it now, in any status. Throws when Paddle cannot answer (any non-2xx included). */
  getSubscription(subscriptionId: string): Promise<PaddleSubscriptionState>;
}

/** True when Paddle may still charge for this subscription: a billing status without a scheduled cancel. */
export function paddleSubscriptionBills(subscription: PaddleSubscriptionState): boolean {
  return PADDLE_BILLING_STATUSES.includes(subscription.status) && subscription.scheduledChange !== "cancel";
}

/** A Paddle API answer with a non-2xx status. */
export class PaddleHttpError extends Error {
  constructor(readonly status: number) {
    super(`paddle request failed with HTTP ${status}`);
  }
}

export class FetchPaddleClient implements PaddleClient {
  private readonly base: string;

  constructor(private readonly apiKey: string, apiBase = "https://api.paddle.com") {
    this.base = apiBase.replace(/\/+$/, "");
  }

  async createPortal(customerId: string): Promise<string> {
    const response = await this.request(`/customers/${encodeURIComponent(customerId)}/portal-sessions`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    const data = asRecord(response.data);
    const urls = asRecord(data.urls);
    const general = asRecord(urls.general);
    const url = stringValue(general.overview) || stringValue(urls.general) || stringValue(data.url);
    if (!url) throw new Error("paddle portal response missing url");
    return url;
  }

  async getCustomerEmail(customerId: string): Promise<string | null> {
    const response = await this.request(`/customers/${encodeURIComponent(customerId)}`, { method: "GET" });
    const email = stringValue(asRecord(response.data).email).trim().toLowerCase();
    return email.includes("@") ? email : null;
  }

  async listSubscriptions(filter: PaddleSubscriptionFilter): Promise<PaddleSubscriptionState[]> {
    const [key, ids] = "customerIds" in filter ? ["customer_id", filter.customerIds] : ["id", filter.subscriptionIds];
    const found: PaddleSubscriptionState[] = [];
    // Paddle takes comma-separated ids; 50 per request keeps the query short.
    for (let start = 0; start < ids.length; start += 50) {
      const query = new URLSearchParams({
        [key]: ids.slice(start, start + 50).join(","),
        status: PADDLE_BILLING_STATUSES.join(","),
        per_page: "200",
      });
      let path: string | null = `/subscriptions?${query.toString()}`;
      for (let page = 0; path; page += 1) {
        if (page >= 50) throw new Error("paddle subscription list did not end");
        const response = await this.request(path, { method: "GET" });
        const data = Array.isArray(response.data) ? response.data : [];
        for (const item of data) {
          const record = asRecord(item);
          found.push({
            id: stringValue(record.id),
            status: stringValue(record.status),
            scheduledChange: stringValue(asRecord(record.scheduled_change).action) || null,
          });
        }
        const pagination = asRecord(asRecord(response.meta).pagination);
        const next = stringValue(pagination.next);
        // The API key only goes to this same base; anything else ends the list as an error.
        if (pagination.has_more !== true || !next) path = null;
        else if (next.startsWith(`${this.base}/`)) path = next.slice(this.base.length);
        else throw new Error("paddle pagination left the api base");
      }
    }
    return found;
  }

  async getSubscription(subscriptionId: string): Promise<PaddleSubscriptionState> {
    const response = await this.request(`/subscriptions/${encodeURIComponent(subscriptionId)}`, { method: "GET" });
    const record = asRecord(response.data);
    const id = stringValue(record.id);
    const status = stringValue(record.status);
    if (id !== subscriptionId || !status) throw new Error("paddle subscription response malformed");
    return { id, status, scheduledChange: stringValue(asRecord(record.scheduled_change).action) || null };
  }

  private async request(path: string, init: RequestInit): Promise<Record<string, unknown>> {
    if (!this.apiKey) throw new Error("PADDLE_API_KEY is not configured");
    let response: Response;
    try {
      response = await fetch(`${this.base}${path}`, {
        ...init,
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          Accept: "application/json",
          "content-type": "application/json",
        },
      });
    } catch (error) {
      throw new Error(`paddle request failed: ${String(error)}`);
    }
    if (!response.ok) throw new PaddleHttpError(response.status);
    const json = (await response.json()) as unknown;
    return asRecord(json);
  }
}

export class FakePaddleClient implements PaddleClient {
  readonly portals: string[] = [];
  readonly customerEmails = new Map<string, string>();
  /** What Paddle reports per customer id and per subscription id; empty means nothing bills. */
  readonly subscriptionsByCustomer = new Map<string, PaddleSubscriptionState[]>();
  readonly subscriptionsById = new Map<string, PaddleSubscriptionState>();
  /** Set to make listSubscriptions throw, as when Paddle is down. */
  listFailure: Error | null = null;
  readonly listCalls: PaddleSubscriptionFilter[] = [];

  async listSubscriptions(filter: PaddleSubscriptionFilter): Promise<PaddleSubscriptionState[]> {
    this.listCalls.push(filter);
    if (this.listFailure) throw this.listFailure;
    const found = "customerIds" in filter
      ? filter.customerIds.flatMap((id) => this.subscriptionsByCustomer.get(id) ?? [])
      : filter.subscriptionIds.flatMap((id) => this.subscriptionsById.get(id) ?? []);
    return found.filter((subscription) => PADDLE_BILLING_STATUSES.includes(subscription.status));
  }

  readonly getCalls: string[] = [];

  /** The stand-in reports a subscription id it was never told about as canceled. */
  async getSubscription(subscriptionId: string): Promise<PaddleSubscriptionState> {
    this.getCalls.push(subscriptionId);
    if (this.listFailure) throw this.listFailure;
    return this.subscriptionsById.get(subscriptionId) ?? { id: subscriptionId, status: "canceled", scheduledChange: null };
  }

  async createPortal(customerId: string): Promise<string> {
    this.portals.push(customerId);
    return `https://example.invalid/portal/${encodeURIComponent(customerId)}`;
  }

  async getCustomerEmail(customerId: string): Promise<string | null> {
    return this.customerEmails.get(customerId) ?? null;
  }
}

export async function verifyPaddleSignature(
  header: string | null,
  body: Uint8Array,
  secret: string,
  now = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  if (!header || !secret) return false;
  let timestamp = "";
  const signatures: string[] = [];
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    const key = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (key === "ts") timestamp = value;
    if (key === "h1") signatures.push(value);
  }
  const seconds = Number(timestamp);
  if (!timestamp || !Number.isSafeInteger(seconds) || Math.abs(now - seconds) > PADDLE_SIGNATURE_MAX_SKEW_SECONDS) {
    return false;
  }
  const prefix = new TextEncoder().encode(`${timestamp}:`);
  const signed = new Uint8Array(prefix.length + body.length);
  signed.set(prefix);
  signed.set(body, prefix.length);
  const mac = await hmacSha256(secret, signed);
  return signatures.some((signature) => {
    if (!/^[0-9a-f]{64}$/i.test(signature)) return false;
    const provided = bytesFromHex(signature);
    return provided !== null && constantTimeEqual(provided, mac);
  });
}

export function eventId(event: Record<string, unknown>, rawBody: Uint8Array): Promise<string> {
  const explicit = stringValue(event.event_id) || stringValue(event.id) || stringValue(event.notification_id);
  if (explicit) return Promise.resolve(explicit);
  return sha256(rawBody).then((digest) => `payload_${base64url(digest)}`);
}

export function occurredAtSeconds(value: unknown, fallback = 0): number {
  if (typeof value !== "string") return fallback;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) ? Math.floor(milliseconds / 1000) : fallback;
}

export function priceIdOf(value: unknown): string | null {
  const record = asRecord(value);
  const direct = stringValue(record.price_id);
  if (direct) return direct;
  return stringValue(asRecord(record.price).id) || null;
}

export function firstPriceId(data: Record<string, unknown>): string | null {
  const items = data.items;
  if (!Array.isArray(items)) return null;
  for (const item of items) {
    const id = priceIdOf(item);
    if (id) return id;
  }
  return null;
}

export function planForPrice(env: Pick<Env, "PADDLE_MONTHLY_PRICE_ID" | "PADDLE_YEARLY_PRICE_ID"> | Record<string, unknown>, priceId: string | null): BillingPlan | null {
  if (!priceId) return null;
  if (stringValue(env.PADDLE_MONTHLY_PRICE_ID) === priceId) return "monthly";
  if (stringValue(env.PADDLE_YEARLY_PRICE_ID) === priceId) return "yearly";
  return null;
}

export function periodEndsAt(data: Record<string, unknown>): string | null {
  const period = asRecord(data.current_billing_period);
  const direct = stringValue(period.ends_at);
  if (direct && Number.isFinite(Date.parse(direct))) return direct;
  const legacy = asRecord(data.billing_period);
  const ends = stringValue(legacy.ends_at);
  return ends && Number.isFinite(Date.parse(ends)) ? ends : null;
}

export function customAccountId(data: Record<string, unknown>): string | null {
  const custom = asRecord(data.custom_data);
  const value = stringValue(custom.account_id).trim();
  return value || null;
}

/** The checkout ticket id the server put into custom_data at checkout. */
export function customTicketId(data: Record<string, unknown>): string | null {
  const value = stringValue(asRecord(data.custom_data).ticket_id).trim();
  return value || null;
}

export function customerIdOf(data: Record<string, unknown>): string | null {
  const direct = stringValue(data.customer_id).trim();
  if (direct) return direct;
  return stringValue(asRecord(data.customer).id).trim() || null;
}

export function emailOf(data: Record<string, unknown>): string | null {
  const values = [data.email, asRecord(data.customer).email, asRecord(data.customer).email_address];
  for (const value of values) {
    const email = stringValue(value).trim().toLowerCase();
    if (email.includes("@")) return email;
  }
  return null;
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

export function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}
