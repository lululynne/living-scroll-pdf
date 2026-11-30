import { defineWorkersConfig, readD1Migrations } from "@cloudflare/vitest-pool-workers/config";

export default defineWorkersConfig(async () => {
  const migrations = await readD1Migrations(new URL("./migrations", import.meta.url).pathname);
  return {
    test: {
      include: ["test/account-worker.test.ts"],
      exclude: ["test/node-account-worker.test.js", "**/node_modules/**", "**/dist/**"],
      setupFiles: ["./test/apply-migrations.ts"],
      poolOptions: {
        workers: {
          wrangler: { configPath: "./wrangler.jsonc" },
          miniflare: {
            bindings: {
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
              TEST_MIGRATIONS: migrations,
            },
          },
        },
      },
    },
  };
});
