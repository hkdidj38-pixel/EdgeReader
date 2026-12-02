import { describe, expect, it } from "vitest";
import { extractMetadata } from "../../src/core/metadata";
import { parseHtml } from "../../src/core/parser";

function meta(html: string, encoding: string | null = null) {
  const parsed = parseHtml(html);
  if ("error" in parsed) throw new Error("parse");
  return extractMetadata(parsed.root, "https://example.com/page", encoding);
}

describe("metadata extraction", () => {
  it("extracts title, description, canonical and Open Graph", () => {
    const m = meta(
      `<html lang="en"><head><title>T</title>
      <meta name="description" content="D">
      <link rel="canonical" href="https://example.com/canonical">
      <meta property="og:title" content="OG Title">
      <meta property="og:image" content="https://example.com/i.png">
      <meta property="og:site_name" content="Site">
      <meta name="author" content="Jane">
      <meta property="article:published_time" content="2026-01-01T00:00:00Z">
      </head><body></body></html>`,
    );
    expect(m.title).toBe("OG Title");
    expect(m.description).toBe("D");
    expect(m.canonical).toBe("https://example.com/canonical");
    expect(m.author).toBe("Jane");
    expect(m.published_time).toBe("2026-01-01T00:00:00Z");
    expect(m.language).toBe("en");
    expect(m.site_name).toBe("Site");
    expect(m.trust_level).toBe("untrusted");
    expect(m.source_url).toBe("https://example.com/page");
  });

  it("rejects a non-http canonical", () => {
    const m = meta('<head><link rel="canonical" href="javascript:alert(1)"></head>');
    expect(m.canonical).toBeUndefined();
  });

  it("reads JSON-LD defensively", () => {
    const m = meta(
      `<head><script type="application/ld+json">{"@type":"Article","headline":"LD Headline","author":{"name":"LD Author"}}</script></head>`,
    );
    expect(m.title).toBe("LD Headline");
    expect(m.author).toBe("LD Author");
  });

  it("records declared encoding", () => {
    const m = meta('<head><meta charset="windows-1252"></head>', null);
    expect(m.encoding_declared).toBe("windows-1252");
  });
});
