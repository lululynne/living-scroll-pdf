import { env } from "cloudflare:test";

await env.DB.exec("PRAGMA foreign_keys = ON");
for (const migration of env.TEST_MIGRATIONS ?? []) {
  await env.DB.batch(migration.queries.map((query) => env.DB.prepare(query)));
}
