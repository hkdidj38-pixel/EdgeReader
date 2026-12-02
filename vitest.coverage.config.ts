/**
 * Responsibility: Coverage-only Vitest config. The Cloudflare Workers pool (workerd) does not
 * implement the V8 inspector Session that @vitest/coverage-v8 needs, so coverage for the pure
 * core modules is collected in a Node environment instead. Production code is unchanged; this
 * file exists purely for the `test:coverage` gate.
 */
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: [
      "tests/unit/fetcher.test.ts",
      "tests/security/fetch-guards.test.ts",
      "tests/unit/auth.test.ts",
      "tests/security/auth-bypass.test.ts",
    ],
    coverage: {
      enabled: true,
      provider: "v8",
      include: ["src/core/fetcher.ts", "src/middleware/auth.ts", "src/app.ts"],
      reporter: ["text"],
    },
  },
});
