import { defineConfig } from "vitest/config";

// Actor tests run in plain Node (localhost fixtures + real local SDK storage),
// never in the root workerd pool. This local config shadows the repo-root
// Cloudflare vitest config when running from this package directory.
export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    testTimeout: 30_000,
  },
});
