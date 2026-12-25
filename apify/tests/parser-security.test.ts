import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import * as cheerio from "cheerio/slim";
import { parseDocument } from "htmlparser2";
import {
  getFeed,
  getElementsByTagName,
  getText,
  findAll,
  findOne,
  removeSubsets,
} from "domutils";
import { parse } from "parse5";

const require = createRequire(import.meta.url);

interface LockPackage {
  version?: string;
  resolved?: string;
  dependencies?: Record<string, string>;
}

interface LockFile {
  packages?: Record<string, LockPackage>;
}

function readLock(relativePath: string): LockFile {
  return JSON.parse(readFileSync(new URL(relativePath, import.meta.url), "utf8")) as LockFile;
}

function installedVersion(specifier: string): string {
  const entry = require.resolve(specifier);
  let directory = dirname(entry);
  while (true) {
    const candidate = resolve(directory, "package.json");
    if (existsSync(candidate)) {
      const packageJson = JSON.parse(readFileSync(candidate, "utf8")) as {
        name?: string;
        version?: string;
      };
      if (packageJson.name === specifier) return packageJson.version ?? "";
    }
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  throw new Error(`unable to resolve version for ${specifier}`);
}

function versionLessThan(version: string, target: string): boolean {
  const left = version.split(".").map((part) => Number(part));
  const right = target.split(".").map((part) => Number(part));
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const leftPart = left[index] ?? 0;
    const rightPart = right[index] ?? 0;
    if (leftPart !== rightPart) return leftPart < rightPart;
  }
  return false;
}

function assertPatchedApifyTree(): void {
  const packages = readLock("../package-lock.json").packages ?? {};
  const cheerio = packages["node_modules/cheerio"];
  const domutilsEntry = packages["node_modules/domutils"];
  const parse5Entry = packages["node_modules/parse5"];

  expect(cheerio?.resolved ?? "").toContain("cheerio-1.2.0-patched.tgz");
  expect(cheerio?.dependencies?.domutils).toBe("^4.1.2");
  expect(cheerio?.dependencies?.parse5).toBe("^8.1.1");
  expect(domutilsEntry?.version).toBe("4.1.2");
  expect(domutilsEntry?.resolved ?? "").toContain("domutils-4.1.2-patched.tgz");
  expect(parse5Entry?.version).toBe("8.1.1");

  for (const [path, entry] of Object.entries(packages)) {
    const name = path.split("/").slice(-1)[0];
    if (name === "domutils" && entry?.version !== undefined) {
      expect(versionLessThan(entry.version, "4.1.0")).toBe(false);
    }
    if (name === "parse5" && entry?.version !== undefined) {
      expect(versionLessThan(entry.version, "8.1.1")).toBe(false);
    }
  }
}

describe("Apify parser dependency closure", () => {
  it("resolves the patched parser chain in the production lockfile", () => {
    assertPatchedApifyTree();
  });

  it("installs the patched runtime packages", () => {
    expect(installedVersion("cheerio")).toBe("1.2.0");
    expect(installedVersion("domutils")).toBe("4.1.2");
    expect(installedVersion("parse5")).toBe("8.1.1");
  });

  it("remediates the parse5 surrogate-pairing crash", { timeout: 20_000 }, () => {
    expect(() => parse("<p>\uDC00\uDC00</p>")).not.toThrow();
    expect(() => cheerio.load("<p>\uDC00\uDC00</p>")).not.toThrow();
  });

  it("remediates the domutils nested-feed media multiplication", { timeout: 20_000 }, () => {
    const count = 500;
    const xml =
      "<rss><channel>" +
      "<item>".repeat(count) +
      "<media:content/>".repeat(count) +
      "</item>".repeat(count) +
      "</channel></rss>";

    const feed = getFeed(parseDocument(xml).children) as
      | { items?: Array<{ media?: unknown[] }> }
      | null
      | undefined;
    const items = feed?.items ?? [];
    const media = items.reduce((sum, item) => sum + (item.media?.length ?? 0), 0);

    expect(items).toHaveLength(1);
    expect(media).toBe(count);
  });

  it("remediates quadratic removeSubsets and selector traversal", { timeout: 20_000 }, () => {
    const count = 5_000;
    const html = "<i>".repeat(count) + "<span></span>".repeat(count) + "</i>".repeat(count);
    const document = parseDocument(html);
    const nodes = getElementsByTagName("i", document);
    expect(nodes).toHaveLength(count);

    const started = performance.now();
    removeSubsets(nodes);
    const $ = cheerio.load(html);
    $("i").find("span");
    const elapsed = performance.now() - started;

    expect(elapsed).toBeLessThan(2_000);
  });

  it("handles deep nesting without stack overflow in text extraction and search", { timeout: 20_000 }, () => {
    const textDocument = parseDocument("<b>".repeat(10_000) + "x");
    expect(() => getText(textDocument)).not.toThrow();
    expect(() => findAll(() => true, textDocument.children)).not.toThrow();

    const findDocument = parseDocument("<b>".repeat(20_000) + "x");
    expect(() => findOne(() => true, findDocument.children)).not.toThrow();
  });

  it("preserves parser extraction behavior in the Apify runtime tree", () => {
    const $ = cheerio.load("<div id='main'><h1>Title</h1><p>One <b>bold</b></p><ul><li>A</li><li>B</li></ul></div>");
    expect($("h1").text()).toBe("Title");
    expect($("p").text()).toBe("One bold");
    expect($("li").map((_index, element) => $(element).text()).get()).toEqual(["A", "B"]);
    expect($("#main").find("b, li").length).toBe(3);
  });
});