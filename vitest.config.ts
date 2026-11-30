/**
 * Responsibility: Vitest configuration — run all tests offline inside workerd
 * via @cloudflare/vitest-pool-workers, using wrangler.toml as the single config source.
 */
import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.toml" },
      // TEST-RUNTIME-ONLY override (see README "Open decisions"):
      // @cloudflare/vitest-pool-workers@0.23.0 bundles a workerd whose newest
      // supported compatibility date is 2026-08-22, while AGENT.md §4 pins
      // wrangler.toml to 2026-11-01. wrangler.toml itself is NOT modified;
      // deploy/dry-run use wrangler's own newer workerd (>= 2026-11-27).
      miniflare: { compatibilityDate: "2026-08-22" },
    }),
  ],
});
