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
      "tests/unit/action-map.test.ts",
      "tests/unit/snapshots.test.ts",
      "tests/unit/markdown.test.ts",
      "tests/unit/readability.test.ts",
      "tests/unit/metadata.test.ts",
      "tests/unit/extractor.test.ts",
      "tests/unit/parser.test.ts",
      "tests/integration/open-pipeline.test.ts",
      "tests/integration/open-content.test.ts",
      "tests/integration/extract-lifecycle.test.ts",
      "tests/integration/act-lifecycle.test.ts",
      "tests/integration/e2e-lifecycle.test.ts",
      "tests/security/open-pipeline.test.ts",
      "tests/security/prompt-injection.test.ts",
      "tests/security/post-authorization.test.ts",
      "tests/unit/authorization.test.ts",
      "tests/unit/robots.test.ts",
      "tests/unit/extractor.test.ts",
    ],
    coverage: {
      enabled: true,
      provider: "v8",
      include: [
        "src/core/fetcher.ts",
        "src/middleware/auth.ts",
        "src/app.ts",
        "src/core/action-map.ts",
        "src/core/markdown.ts",
        "src/core/metadata.ts",
        "src/core/parser.ts",
        "src/core/readability.ts",
        "src/core/extractor.ts",
        "src/routes/open.ts",
        "src/routes/act.ts",
        "src/routes/extract.ts",
        "src/routes/authorize.ts",
        "src/security/authorization.ts",
        "src/security/robots.ts",
        "src/core/pipeline.ts",
        "src/storage/snapshots.ts",
      ],
      reporter: ["text"],
    },
  },
});
