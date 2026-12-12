/** Coverage collection for the selected core and authentication tests. */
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
