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
  it.each<[string, string, string[]]>([
    [
      "headings and paragraphs",
      "<html><body><h1>Title</h1><p>Hello world</p></body></html>",
      ["# Title", "Hello world"],
    ],
    ["bold and italic", "<p>a <strong>b</strong> and <em>c</em></p>", ["**b**", "*c*"]],
    [
      "nested lists",
      "<ul><li>One<ul><li>Nested</li></ul></li><li>Two</li></ul>",
      ["- One", "  - Nested", "- Two"],
    ],
    ["ordered lists", "<ol><li>first</li><li>second</li></ol>", ["1. first", "2. second"]],
    [
      "tables",
      "<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>",
      ["| A | B |", "| --- | --- |", "| 1 | 2 |"],
    ],
    ["code blocks without escaping", "<pre><code>a < b && c</code></pre>", ["```", "a < b && c"]],
    ["inline code", "<p>use <code>x=1</code> here</p>", ["`x=1`"]],
    [
      "escapes markdown-sensitive text",
      "<p>star * and bracket [ and underscore _</p>",
      ["\\*", "\\[", "\\_"],
    ],
  ])("converts %s", (_name, html, expected) => {
    const out = md(html);
    for (const fragment of expected) expect(out).toContain(fragment);
  });

  it("keeps safe links and drops unsafe schemes", () => {
    const out = md(
      '<p><a href="https://ok.example/x">ok</a> <a href="javascript:alert(1)">bad</a></p>',
    );
    expect(out).toContain("[ok](https://ok.example/x)");
    expect(out).not.toContain("javascript:");
  });

  it("contains untrusted code delimiters and backslashes", () => {
    expect(md("<p><code>\\`x`</code></p>")).toBe("`` \\`x` ``");
    const block = md("<pre>before\n`````\nafter</pre>");
    expect(block.startsWith("``````\n")).toBe(true);
    expect(block.endsWith("\n``````")).toBe(true);
  });

  it("escapes link destinations and image labels", () => {
    expect(md('<p><a href="https://example.com/a)b">x</a></p>')).toContain(
      "(https://example.com/a%29b)",
    );
    expect(md('<p><img src="/x" alt="a]b"></p>')).toContain("![a\\]b]");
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
