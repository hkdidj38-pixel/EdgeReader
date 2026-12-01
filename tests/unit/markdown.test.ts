/**
 * Unit tests for core/markdown.ts: structured Markdown generation (headings, lists, tables,
 * blockquotes, code, links, images), Markdown-metacharacter escaping, raw-HTML prevention,
 * dangerous-scheme stripping, and the 500 KB cap. Offline, no fixtures needed for the core.
 */

import * as cheerio from "cheerio/slim";
import { describe, expect, it } from "vitest";
import { MAX_MARKDOWN_LENGTH, toMarkdown } from "../../src/core/markdown";

function md(html: string): string {
  const $ = cheerio.load(html);
  // cheerio/slim does not synthesize <body> for fragments; mirror the readability fallback.
  const scope = $("body").length > 0 ? $("body") : $.root();
  const result = toMarkdown($, scope);
  if ("error" in result) throw new Error(result.error.message);
  return result.markdown;
}

describe("markdown walker", () => {
  it("renders headings, paragraphs and emphasis", () => {
    const out = md("<h1>Title</h1><p>Plain <strong>bold</strong> and <em>italic</em> text.</p>");
    expect(out).toContain("# Title");
    expect(out).toContain("**bold**");
    expect(out).toContain("*italic*");
  });

  it("renders ordered and unordered lists", () => {
    const out = md("<ul><li>alpha</li><li>beta</li></ul><ol><li>one</li><li>two</li></ol>");
    expect(out).toContain("- alpha");
    expect(out).toContain("- beta");
    expect(out).toMatch(/1\. one/);
    expect(out).toMatch(/2\. two/);
  });

  it("renders nested lists with indentation", () => {
    const out = md("<ul><li>parent<ul><li>child</li></ul></li><li>sibling</li></ul>");
    expect(out).toContain("- parent");
    expect(out).toMatch(/^\s{2}- child$/m);
    expect(out).toContain("- sibling");
  });

  it("renders GFM tables with header separators and escaped pipes", () => {
    const out = md(
      "<table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td><td>x|y</td></tr></tbody></table>",
    );
    expect(out).toContain("| A | B |");
    expect(out).toContain("| --- | --- |");
    expect(out).toContain("x\\|y");
  });

  it("renders blockquotes with > prefixes", () => {
    const out = md("<blockquote><p>quoted line</p></blockquote>");
    expect(out).toContain("> quoted line");
  });

  it("renders fenced code blocks without escaping inside", () => {
    const out = md('<pre><code class="language-js">const x = [1, 2];</code></pre>');
    expect(out).toContain("```js");
    expect(out).toContain("const x = [1, 2];");
    expect(out).toContain("```");
  });

  it("renders links and drops javascript:/data: hrefs", () => {
    const out = md(
      '<p><a href="https://example.com/a">ok</a> <a href="javascript:alert(1)">bad</a> <a href="data:text/html,x">worse</a></p>',
    );
    expect(out).toContain("[ok](https://example.com/a)");
    expect(out).not.toContain("javascript:");
    expect(out).not.toContain("data:");
    // text of dangerous links is preserved as plain text
    expect(out).toContain("bad");
    expect(out).toContain("worse");
  });

  it("renders images with alt text", () => {
    const out = md('<p><img src="https://example.com/i.png" alt="a pic"></p>');
    expect(out).toContain("![a pic](https://example.com/i.png)");
  });

  it("escapes raw HTML so it can never appear in output", () => {
    const out = md("<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>");
    expect(out).toContain("&lt;script&gt;");
    expect(out).not.toContain("<script>");
  });

  it("escapes markdown metacharacters so page text cannot fake structure", () => {
    // Each metachar in its own paragraph so it lands at a markdown line start, where
    // headings/quotes/lists are fakeable.
    const out = md(
      "<p>[link](x)</p><p>&gt; quote</p><p>- list</p><p>`code`</p><p>*em*</p><p>_ul_</p>",
    );
    expect(out).toContain("\\[link\\](x)");
    // > is entity-escaped (&gt;), which cannot fake a blockquote at line start.
    expect(out).toContain("&gt; quote");
    expect(out).not.toMatch(/^> quote$/m);
    expect(out).toContain("\\- list");
    expect(out).toContain("\\`code\\`");
    expect(out).toContain("\\*em\\*");
    expect(out).toContain("\\_ul\\_");
    // A mid-line # is not a heading marker in Markdown and needs no escape.
    const mid = md("<p>text # not a heading</p>");
    expect(mid).toContain("text # not a heading");
  });

  it("escapes a page-authored --- line so it cannot fake an hr or boundary marker", () => {
    expect(md("<p>---</p>")).toContain("\\---");
    expect(md("<p>---</p>")).not.toMatch(/^---$/m);
  });

  it("drops script/style content entirely", () => {
    const out = md("<script>evil()</script><style>body{}</style><p>kept</p>");
    expect(out).not.toContain("evil()");
    expect(out).not.toContain("body{}");
    expect(out).toContain("kept");
  });

  it("handles an empty page without throwing", () => {
    const out = md("<body></body>");
    expect(out).toBe("");
  });

  it("handles malformed HTML gracefully (auto-closed tags)", () => {
    const out = md("<p>unclosed <b>bold<p>next");
    expect(out).toContain("unclosed");
    expect(out).toContain("next");
  });

  it("truncates output beyond the 500 KB cap and reports truncated=true", () => {
    const $ = cheerio.load(`<p>${"x".repeat(MAX_MARKDOWN_LENGTH + 5000)}</p>`);
    const result = toMarkdown($, $.root());
    expect("markdown" in result).toBe(true);
    if ("error" in result) throw new Error("unexpected error");
    expect(result.truncated).toBe(true);
    expect(result.markdown.length).toBeLessThanOrEqual(MAX_MARKDOWN_LENGTH + 64);
    expect(result.markdown).toContain("[markdown truncated at 500 KB]");
  });

  it("is deterministic for identical input", () => {
    const html = "<h2>Same</h2><ul><li>a</li><li>b</li></ul>";
    expect(md(html)).toBe(md(html));
  });
});
