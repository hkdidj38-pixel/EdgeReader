import { defineConfig } from "vitest/config";

// Actor tests run in Node using localhost fixtures and local SDK storage.
export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    testTimeout: 30_000,
  },
});
