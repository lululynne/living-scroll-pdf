import { bytesFromHex, constantTimeEqual, hmacSha256, sha256, base64url } from "./crypto";

export const PADDLE_SIGNATURE_MAX_SKEW_SECONDS = 5 * 60;

export type BillingPlan = "monthly" | "yearly";

export type PaddleCheckout = {
  priceId: string;
  customData: Record<string, string>;
};

export interface PaddleClient {
  createPortal(customerId: string): Promise<string>;
  cancelSubscription(subscriptionId: string): Promise<void>;
  /** Live check: Paddle has the subscription canceled or scheduled to cancel (or does not have it). */
  cancelSettled?(subscriptionId: string): Promise<boolean>;
  getCustomerEmail(customerId: string): Promise<string | null>;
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

  /**
   * Resolves once Paddle has the subscription canceled or scheduled to cancel,
   * judged only from Paddle's own answers: the cancel response, or a fresh read
   * of the subscription. The request uses effective_from (Paddle API reference,
   * "Cancel a subscription"; default next_billing_period). A paused subscription
   * can only be canceled immediately, so one the read shows paused is canceled
   * with effective_from "immediately". A read answering 404 counts as done: a
   * subscription Paddle does not have cannot bill again. Any other failure
   * (network, 5xx, 401, still billable) throws.
   */
  async cancelSubscription(subscriptionId: string): Promise<void> {
    const path = `/subscriptions/${encodeURIComponent(subscriptionId)}`;
    let cancelError: unknown = null;
    try {
      if (paddleCancelSettled(await this.cancelRequest(path, "next_billing_period"))) return;
    } catch (error) {
      cancelError = error;
    }
    let current: Record<string, unknown> | null;
    try { current = await this.readSubscription(path); } catch (readError) {
      throw cancelError ?? readError;
    }
    if (current === null || paddleCancelSettled(current)) return;
    if (stringValue(current.status) === "paused") {
      if (paddleCancelSettled(await this.cancelRequest(path, "immediately"))) return;
      throw new Error("paddle cancel of a paused subscription not confirmed");
    }
    throw cancelError ?? new Error("paddle cancel not confirmed");
  }

  /** Live read: true when Paddle has the subscription canceled, scheduled to cancel, or does not have it (404). */
  async cancelSettled(subscriptionId: string): Promise<boolean> {
    const current = await this.readSubscription(`/subscriptions/${encodeURIComponent(subscriptionId)}`);
    return current === null || paddleCancelSettled(current);
  }

  private async cancelRequest(path: string, effectiveFrom: "next_billing_period" | "immediately"): Promise<Record<string, unknown>> {
    const response = await this.request(`${path}/cancel`, {
      method: "POST",
      body: JSON.stringify({ effective_from: effectiveFrom }),
    });
    return asRecord(response.data);
  }

  /** The subscription entity, or null when Paddle answers 404. */
  private async readSubscription(path: string): Promise<Record<string, unknown> | null> {
    try { return asRecord((await this.request(path, { method: "GET" })).data); } catch (error) {
      if (error instanceof PaddleHttpError && error.status === 404) return null;
      throw error;
    }
  }

  async getCustomerEmail(customerId: string): Promise<string | null> {
    const response = await this.request(`/customers/${encodeURIComponent(customerId)}`, { method: "GET" });
    const email = stringValue(asRecord(response.data).email).trim().toLowerCase();
    return email.includes("@") ? email : null;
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
  readonly canceled: string[] = [];
  readonly portals: string[] = [];
  readonly customerEmails = new Map<string, string>();

  async createPortal(customerId: string): Promise<string> {
    this.portals.push(customerId);
    return `https://example.invalid/portal/${encodeURIComponent(customerId)}`;
  }

  async cancelSubscription(subscriptionId: string): Promise<void> {
    this.canceled.push(subscriptionId);
  }

  /** Live cancel state per subscription for tests; unset means canceled through this client. */
  readonly settled = new Map<string, boolean>();

  async cancelSettled(subscriptionId: string): Promise<boolean> {
    return this.settled.get(subscriptionId) ?? this.canceled.includes(subscriptionId);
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

/** True when Paddle's subscription entity is canceled or has a cancel scheduled. */
export function paddleCancelSettled(subscription: Record<string, unknown>): boolean {
  return stringValue(subscription.status) === "canceled"
    || stringValue(asRecord(subscription.scheduled_change).action) === "cancel";
}
