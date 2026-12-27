import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import * as cheerio from "cheerio/slim";
import * as domutils from "domutils";
import { findAll, findOne, getElementsByTagName, getFeed, getText, removeSubsets } from "domutils";
import { parseDocument } from "htmlparser2";
import { parse } from "parse5";
import { describe, expect, it } from "vitest";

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

function assertPatchedTree(label: string, relativeLockPath: string): void {
  const packages = readLock(relativeLockPath).packages ?? {};
  const cheerio = packages["node_modules/cheerio"];
  const domutilsEntry = packages["node_modules/domutils"];
  const parse5Entry = packages["node_modules/parse5"];

  expect(cheerio?.resolved ?? "", `${label}: cheerio artifact`).toContain(
    "cheerio-1.2.0-patched.tgz",
  );
  expect(cheerio?.dependencies?.domutils, `${label}: cheerio domutils range`).toBe("^4.1.2");
  expect(cheerio?.dependencies?.parse5, `${label}: cheerio parse5 range`).toBe("^8.1.1");
  expect(domutilsEntry?.version, `${label}: domutils version`).toBe("4.1.2");
  expect(domutilsEntry?.resolved ?? "", `${label}: domutils artifact`).toContain(
    "domutils-4.1.2-patched.tgz",
  );
  expect(parse5Entry?.version, `${label}: parse5 version`).toBe("8.1.1");

  for (const [path, entry] of Object.entries(packages)) {
    const name = path.split("/").slice(-1)[0];
    if (name === "domutils" && entry?.version !== undefined) {
      expect(
        versionLessThan(entry.version, "4.1.0"),
        `${label}: vulnerable domutils ${path}@${entry.version}`,
      ).toBe(false);
    }
    if (name === "parse5" && entry?.version !== undefined) {
      expect(
        versionLessThan(entry.version, "8.1.1"),
        `${label}: vulnerable parse5 ${path}@${entry.version}`,
      ).toBe(false);
    }
  }
}

describe("Gate 1 parser dependency closure", () => {
  it("resolves patched Cheerio/domutils/parse5 in the root and Apify lockfiles", () => {
    assertPatchedTree("root", "../../package-lock.json");
    assertPatchedTree("apify", "../../apify/package-lock.json");
  });

  it("installs the patched runtime packages", () => {
    expect(installedVersion("cheerio")).toBe("1.2.0");
    expect(installedVersion("domutils")).toBe("4.1.2");
    expect(installedVersion("parse5")).toBe("8.1.1");
  });

  it("re-exports the selector-engine type guards from the patched domutils", () => {
    expect(typeof domutils.isTag).toBe("function");
    expect(typeof domutils.isText).toBe("function");
    expect(typeof domutils.isComment).toBe("function");
    expect(typeof domutils.isCDATA).toBe("function");
    expect(typeof domutils.isDocument).toBe("function");
    expect(typeof domutils.isDirective).toBe("function");
  });

  it("preserves extraction, selection and serialization behavior", () => {
    const html = `
      <html><head><title>Test &amp; Benchmark</title>
      <meta name="description" content="A parser compatibility fixture">
      </head><body>
      <div id="main" class="container">
        <h1>Title</h1>
        <p>One <b>bold</b> and <i>italic</i>.</p>
        <ul id="list"><li data-id="1">A</li><li data-id="2">B</li></ul>
        <table id="table"><tr><th>H</th></tr><tr><td>1</td><td>2</td></tr></table>
        <form action="/submit" method="post"><input name="q" value="v" required><select name="s"><option value="1">One</option></select></form>
        <a href="https://example.com/a?x=1&amp;y=2">link</a>
        <script>var ignored = 1;</script><style>.a { color: red; }</style>
      </div>
      </body></html>`;
    const $ = cheerio.load(html);

    expect($("title").text()).toBe("Test & Benchmark");
    expect($('meta[name="description"]').attr("content")).toBe("A parser compatibility fixture");
    expect($("#main").find("b, i").length).toBe(2);
    expect(
      $("#list li")
        .map((_index, element) => $(element).attr("data-id"))
        .get(),
    ).toEqual(["1", "2"]);
    expect($("#list li").first().next().text()).toBe("B");
    expect($("b").closest("div").attr("id")).toBe("main");
    expect($("#list li").filter(":first").text()).toBe("A");
    expect($("#list li").not(":first").length).toBe(1);
    expect($("#main").has("table").length).toBe(1);
    expect($("#main").is("div")).toBe(true);
    expect($("#main").contents().length).toBeGreaterThan(0);
    expect($("#table tr").length).toBe(2);
    expect($("input").val()).toBe("v");
    expect($("input").attr("required")).toBeDefined();
    expect($("select option").text()).toBe("One");
    expect($("a").attr("href")).toBe("https://example.com/a?x=1&y=2");
    expect($("script").length).toBe(1);
    expect($("style").length).toBe(1);
    expect($("#main").html()).toContain("<h1>Title</h1>");

    const cloned = $("h1").clone();
    expect(cloned.text()).toBe("Title");
    const appended = cheerio.load("<div></div>");
    appended("div").append("<span>new</span>");
    expect(appended("span").text()).toBe("new");
    const prepended = cheerio.load("<div></div>");
    prepended("div").prepend("<span>new</span>");
    expect(prepended("div").children().first().is("span")).toBe(true);
    const replaced = cheerio.load("<div><b>x</b></div>");
    replaced("b").replaceWith("<i>y</i>");
    expect(replaced("i").text()).toBe("y");
    const wrapped = cheerio.load("<div><b>x</b></div>");
    wrapped("b").wrap("<section></section>");
    expect(wrapped("section b").length).toBe(1);
    const beforeAfter = cheerio.load("<div><b>x</b></div>");
    beforeAfter("b").after("<i>y</i>");
    beforeAfter("b").before("<u>z</u>");
    expect(beforeAfter("div").html()).toBe("<u>z</u><b>x</b><i>y</i>");
    const emptied = cheerio.load("<div><b>x</b></div>");
    emptied("b").empty();
    expect(emptied("b").html()).toBe("");
    const toggled = cheerio.load('<div class="a"></div>');
    toggled("div").addClass("b").removeClass("a");
    expect(toggled("div").attr("class")).toBe("b");
    const data = cheerio.load("<div></div>");
    data("div").data("key", 1);
    expect(data("div").data("key")).toBe(1);
    const val = cheerio.load('<input value="z">');
    expect(val("input").val()).toBe("z");
    const appendedTo = cheerio.load("<div></div><span>s</span>");
    appendedTo("span").appendTo(appendedTo("div"));
    expect(appendedTo("div span").length).toBe(1);
  });

  it("parses malformed HTML without executing script or style content", () => {
    const $ = cheerio.load("<p>unclosed<table><tr><td>x<div><span>y");
    expect($("span").text()).toBe("y");
    expect($("script").length).toBe(0);
  });
});

describe("CVE-2026-133245 parse5 surrogate pairing", () => {
  it("parses consecutive low surrogates without throwing", () => {
    expect(() => parse("<p>\uDC00\uDC00</p>")).not.toThrow();
    expect(() => cheerio.load("<p>\uDC00\uDC00</p>")).not.toThrow();
  });
});

describe("CVE-2026-145165 domutils removeSubsets and selector performance", () => {
  it("handles the advisory wide/nested .find() document within budget", { timeout: 20_000 }, () => {
    const count = 5_000;
    const html = "<i>".repeat(count) + "<span></span>".repeat(count) + "</i>".repeat(count);
    const $ = cheerio.load(html);
    const started = performance.now();
    $("i").find("span");
    const elapsed = performance.now() - started;

    expect($("i").length).toBe(count);
    // The advisory reports ~1.5 s at 2,200 elements and ~15 s at 5,000 with
    // domutils <= 4.0.2. The patched implementation is linear.
    expect(elapsed).toBeLessThan(2_000);
  });

  it("removeSubsets handles the advisory wide/nested node list within budget", {
    timeout: 20_000,
  }, () => {
    const count = 5_000;
    const document = parseDocument(
      "<i>".repeat(count) + "<span></span>".repeat(count) + "</i>".repeat(count),
    );
    const nodes = getElementsByTagName("i", document);
    expect(nodes).toHaveLength(count);

    const started = performance.now();
    removeSubsets(nodes);
    const elapsed = performance.now() - started;

    expect(elapsed).toBeLessThan(2_000);
  });
});

describe("CVE-2026-145164 domutils getFeed nested items", () => {
  it("does not multiply media objects for nested feed items", { timeout: 20_000 }, () => {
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
});

describe("domutils 4.1.2 deep-document bounds", () => {
  it("extracts text and searches deep nesting without stack overflow", { timeout: 20_000 }, () => {
    const textDocument = parseDocument("<b>".repeat(10_000) + "x");
    expect(() => getText(textDocument)).not.toThrow();
    expect(() => findAll(() => true, textDocument.children)).not.toThrow();

    const findDocument = parseDocument("<b>".repeat(20_000) + "x");
    expect(() => findOne(() => true, findDocument.children)).not.toThrow();
  });
});
