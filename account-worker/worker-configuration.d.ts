interface Env {
  DB: D1Database;
  SCROLL_CLOUD?: R2Bucket;
  PUBLIC_API_ORIGIN?: string;
  EMAIL_SENDER?: SendEmail;
  WEB_ORIGIN?: string;
  EMAIL_FROM?: string;
  AUTH_REQUEST_LIMIT?: string;
  AUTH_REQUEST_WINDOW_SECONDS?: string;
  PADDLE_MONTHLY_PRICE_ID?: string;
  PADDLE_YEARLY_PRICE_ID?: string;
  PADDLE_API_BASE?: string;
  PADDLE_API_KEY: string;
  PADDLE_WEBHOOK_SECRET: string;
  SESSION_PEPPER: string;
  APPLE_BUNDLE_ID?: string;
  APPLE_ENVIRONMENTS?: string;
  CLOUD_PURGE_ENABLED?: string;
  TEST_MIGRATIONS?: Array<{ name: string; queries: string[] }>;
}

declare module "cloudflare:test" {
  interface ProvidedEnv extends Env {}
}
