/**
 * Responsibility: Phase 5 network/browser-supply-chain verification —
 * EdgeReader must not depend on Chromium, Playwright, Puppeteer or
 * Selenium anywhere: manifests, lockfiles, source imports, Dockerfiles,
 * or the Rust bridge dependency graph (OxiBrowser is the vendored engine
 * itself, checked through its Cargo manifests). Pure file checks — no
 * network. Any match fails the suite (never a skip).
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const root = new URL("../../", import.meta.url).pathname;

const read = (rel: string): string => readFileSync(root + rel, "utf8");

/** Package names that would constitute a forbidden browser automation dep. */
const FORBIDDEN_PACKAGES = [
  "playwright",
  "puppeteer",
  "selenium",
  "chromedriver",
  "chrome-launcher",
];

const FORBIDDEN_SOURCE_TOKENS = /\b(playwright|puppeteer|selenium-webdriver)\b/;

function lockPackageNames(lockfile: string): string[] {
  const parsed = JSON.parse(lockfile) as { packages?: Record<string, unknown> };
  return Object.keys(parsed.packages ?? {}).map((p) => p.replace(/^.*node_modules\//, ""));
}

describe("no Chromium/Playwright/Puppeteer dependency (Phase 5)", () => {
  it("root manifests declare no browser automation package", () => {
    for (const rel of ["package.json", "apify/package.json"]) {
      const pkg = JSON.parse(read(rel)) as Record<string, Record<string, string> | undefined>;
      for (const section of ["dependencies", "devDependencies"]) {
        const names = Object.keys(pkg[section] ?? {});
        for (const bad of FORBIDDEN_PACKAGES) {
          expect(
            names.filter((n) => n === bad || n.includes(bad)),
            `${rel} ${section} must not contain ${bad}`,
          ).toEqual([]);
        }
      }
    }
  });

  it("lockfiles install no browser automation package", () => {
    for (const rel of ["package-lock.json", "apify/package-lock.json"]) {
      const names = lockPackageNames(read(rel));
      for (const bad of FORBIDDEN_PACKAGES) {
        expect(
          names.filter((n) => n === bad || n.includes(bad)),
          `${rel} must not install ${bad}`,
        ).toEqual([]);
      }
    }
  });

  it("no source, test or script imports a browser automation library", () => {
    // The only tolerated textual mentions are this audit's own tokens and
    // documentation prose; imports/requires are what matter.
    const files = [
      "src/app.ts",
      "src/core/pipeline.ts",
      "apify/src/main.ts",
      "apify/src/main-hybrid.ts",
      "apify/src/browser-adapter.ts",
      "apify/src/browser-fallback.ts",
      "apify/src/hybrid-router.ts",
      "scripts/check-static-release.mjs",
      "scripts/browser-benchmark.mjs",
    ];
    for (const rel of files) {
      const src = read(rel);
      expect(
        /from\s+["'](playwright|puppeteer|selenium)/.test(src) ||
          /require\(["'](playwright|puppeteer|selenium)/.test(src) ||
          /import\(["'](playwright|puppeteer|selenium)/.test(src),
        `${rel} must not import a browser automation library`,
      ).toBe(false);
      if (rel !== "scripts/check-static-release.mjs") {
        expect(
          FORBIDDEN_SOURCE_TOKENS.test(src),
          `${rel} must not reference browser automation`,
        ).toBe(false);
      }
    }
  });

  it("Dockerfiles install no Chromium/Playwright system package", () => {
    const dockerfile = read("apify/Dockerfile");
    expect(/chromium|chrome|playwright|puppeteer/i.test(dockerfile)).toBe(false);
  });

  it("Rust bridge manifests carry no Chromium/Playwright/Selenium crate", () => {
    for (const rel of ["apify/browser/Cargo.toml", "apify/browser/Cargo.lock"]) {
      const manifest = read(rel);
      expect(
        /chromium|playwright|puppeteer|selenium|headless_chrome/i.test(manifest),
        `${rel} must not depend on a Chromium-family crate`,
      ).toBe(false);
    }
  });
});
