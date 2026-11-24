import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/node-account-worker.test.js"],
    environment: "node",
    pool: "forks",
    fileParallelism: false,
  },
});
