import { describe, expect, it } from "vitest";
import { toMarkdown } from "../../src/core/markdown";
import { parseHtml } from "../../src/core/parser";
import { selectMain } from "../../src/core/readability";

function md(html: string): string {
  const parsed = parseHtml(html);
  if ("error" in parsed) throw new Error("parse");
  const content = selectMain(parsed.root).content[0];
  return toMarkdown(parsed.root, content, "https://example.com/").markdown;
}

describe("markdown conversion", () => {
  it("converts headings and paragraphs", () => {
    const out = md("<html><body><h1>Title</h1><p>Hello world</p></body></html>");
    expect(out).toContain("# Title");
    expect(out).toContain("Hello world");
  });

  it("converts bold and italic", () => {
    const out = md("<p>a <strong>b</strong> and <em>c</em></p>");
    expect(out).toContain("**b**");
    expect(out).toContain("*c*");
  });

  it("converts nested lists", () => {
    const out = md("<ul><li>One<ul><li>Nested</li></ul></li><li>Two</li></ul>");
    expect(out).toContain("- One");
    expect(out).toContain("  - Nested");
    expect(out).toContain("- Two");
  });

  it("converts ordered lists", () => {
    const out = md("<ol><li>first</li><li>second</li></ol>");
    expect(out).toContain("1. first");
    expect(out).toContain("2. second");
  });

  it("converts tables", () => {
    const out = md("<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>");
    expect(out).toContain("| A | B |");
    expect(out).toContain("| --- | --- |");
    expect(out).toContain("| 1 | 2 |");
  });

  it("converts code blocks without escaping", () => {
    const out = md("<pre><code>a < b && c</code></pre>");
    expect(out).toContain("```");
    expect(out).toContain("a < b && c");
  });

  it("converts inline code", () => {
    const out = md("<p>use <code>x=1</code> here</p>");
    expect(out).toContain("`x=1`");
  });

  it("escapes markdown-sensitive text", () => {
    const out = md("<p>star * and bracket [ and underscore _</p>");
    expect(out).toContain("\\*");
    expect(out).toContain("\\[");
    expect(out).toContain("\\_");
  });

  it("keeps safe links and drops unsafe schemes", () => {
    const out = md(
      '<p><a href="https://ok.example/x">ok</a> <a href="javascript:alert(1)">bad</a></p>',
    );
    expect(out).toContain("[ok](https://ok.example/x)");
    expect(out).not.toContain("javascript:");
  });

  it("handles unicode", () => {
    const out = md("<p>café — 日本語</p>");
    expect(out).toContain("café");
    expect(out).toContain("日本語");
  });

  it("handles empty content", () => {
    const out = md("<html><body></body></html>");
    expect(out.trim()).toBe("");
  });

  it("is deterministic", () => {
    const html = "<h1>H</h1><p>a <b>b</b></p><ul><li>x</li></ul>";
    expect(md(html)).toBe(md(html));
  });

  it("reports truncation for oversized output", () => {
    const big = "word ".repeat(200000);
    const out = md(`<p>${big}</p>`);
    expect(out.length).toBeLessThanOrEqual(500 * 1024);
  });
});
