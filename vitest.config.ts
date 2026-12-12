/**
 * Responsibility: Vitest configuration — run all tests offline inside workerd
 * via @cloudflare/vitest-pool-workers, using wrangler.toml as the single config source.
 */
import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // Node-lane Actor tests live in apify/tests and run under apify's own plain
  // Node vitest config; keep them out of Worker (workerd) discovery here.
  test: {
    exclude: ["**/node_modules/**", "**/dist/**", "**/apify/**"],
  },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.toml" },
      // TEST-RUNTIME-ONLY override (see README "Open decisions"):
      // @cloudflare/vitest-pool-workers@0.23.0 bundles a workerd whose newest
      // supported compatibility date is 2026-08-22, while AGENT.md §4 pins
      // wrangler.toml to 2026-11-01. wrangler.toml itself is NOT modified;
      // deploy/dry-run use wrangler's own newer workerd (>= 2026-11-27).
      miniflare: {
        compatibilityDate: "2026-08-22",
        // TEST-ONLY bindings (never real secrets): the integration tests call the
        // worker via SELF with `Bearer test-api-key`, and the token flow needs a
        // HMAC key. Neither value is a production credential.
        bindings: {
          API_KEYS_HASHED: "4c806362b613f7496abf284146efd31da90e4b16169fe001841ca17290f427c4", // sha256("test-api-key")
          SERVER_SECRET: "test-server-secret",
        },
      },
    }),
  ],
});
