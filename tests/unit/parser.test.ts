import { describe, expect, it } from "vitest";
import { MAX_DEPTH, measureDom, parseHtml } from "../../src/core/parser";

describe("parser", () => {
  it("parses valid HTML", () => {
    const r = parseHtml("<html><body><p>hi</p></body></html>");
    expect("root" in r).toBe(true);
  });

  it("parses malformed HTML without throwing", () => {
    const r = parseHtml("<p>unclosed<table><tr><td>x<div><span>y");
    expect("root" in r).toBe(true);
  });

  // F6: depth below the 20k element cap still overflowed recursive
  // consumers (markdown walker, readability, cheerio serialization).
  it("rejects deeply nested HTML with RESOURCE_LIMIT_EXCEEDED instead of RangeError", () => {
    for (const depth of [MAX_DEPTH + 1, 1000, 5000]) {
      const html = `<html><body>${"<div>".repeat(depth)}x${"</div>".repeat(depth)}</body></html>`;
      const r = parseHtml(html);
      expect("error" in r).toBe(true);
      if ("error" in r) expect(r.error.code).toBe("RESOURCE_LIMIT_EXCEEDED");
    }
  });

  it("accepts nesting at the depth bound", () => {
    const depth = MAX_DEPTH - 10;
    const html = `<html><body>${"<div>".repeat(depth)}x${"</div>".repeat(depth)}</body></html>`;
    const r = parseHtml(html);
    expect("root" in r).toBe(true);
    if ("root" in r) expect(r.maxDepth).toBeLessThanOrEqual(MAX_DEPTH);
  });

  it("measureDom is iterative over a synthetic over-deep tree", () => {
    type N = { type: string; children?: N[] };
    let node: N = { type: "tag", children: [] };
    const root: N = node;
    for (let i = 0; i < 100_000; i++) {
      const child: N = { type: "tag", children: [] };
      node.children = [child];
      node = child;
    }
    const m = measureDom(root);
    expect("error" in m).toBe(true);
  });

  it.each(["script", "style"])("counts %s elements and checks their depth", (tag) => {
    const element = `<${tag}></${tag}>`;
    expect(parseHtml(`<div>${element}</div>`)).toMatchObject({
      elementCount: 2,
      maxDepth: 2,
    });
    const deep = parseHtml("<div>".repeat(MAX_DEPTH) + element + "</div>".repeat(MAX_DEPTH));
    expect(deep).toEqual({ error: { code: "RESOURCE_LIMIT_EXCEEDED" } });
  });

  it("rejects excessive DOM with RESOURCE_LIMIT_EXCEEDED", () => {
    let html = "<html><body>";
    for (let i = 0; i < 12000; i++) html += `<div><span>${i}</span></div>`;
    html += "</body></html>";
    const r = parseHtml(html);
    expect("error" in r).toBe(true);
    if ("error" in r) expect(r.error.code).toBe("RESOURCE_LIMIT_EXCEEDED");
  });
});
