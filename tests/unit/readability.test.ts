import { describe, expect, it } from "vitest";
import { parseHtml } from "../../src/core/parser";
import { selectMain } from "../../src/core/readability";

describe("readability", () => {
  it("prefers an article with substantial text", () => {
    const ps = Array.from(
      { length: 20 },
      (_, i) => `<p>Paragraph ${i} with a good amount of meaningful body text for scoring.</p>`,
    ).join("");
    const html = `<html><body><nav>${Array.from({ length: 30 }, (_, i) => `<a href="/n${i}">nav ${i}</a>`).join("")}</nav><article><h1>Title</h1>${ps}</article></body></html>`;
    const parsed = parseHtml(html);
    if ("error" in parsed) throw new Error("parse");
    const r = selectMain(parsed.root);
    expect(r.confidence).toBe("high");
    expect(r.fallback).toBe(false);
  });

  it("falls back to body for a non-article page", () => {
    const html = "<html><body><p>just a little text</p></body></html>";
    const parsed = parseHtml(html);
    if ("error" in parsed) throw new Error("parse");
    const r = selectMain(parsed.root);
    expect(r.fallback).toBe(true);
  });

  it("strips hidden and script content", () => {
    const html = `<html><body><article>${"<p>real content word ".repeat(40)}</p><div hidden>secret</div><script>var x=1</script></article></body></html>`;
    const parsed = parseHtml(html);
    if ("error" in parsed) throw new Error("parse");
    const r = selectMain(parsed.root);
    const text = parsed.root.html(r.content);
    expect(text).not.toContain("secret");
    expect(text).not.toContain("var x");
  });
});
