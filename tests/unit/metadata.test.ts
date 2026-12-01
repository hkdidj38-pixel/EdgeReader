/**
 * Unit tests for core/metadata.ts (§12 PageMetadata): title/meta/OG/canonical/author/
 * published_time/language/site_name, JSON-LD fallbacks (validated), per-field bounding, and
 * the encoding declared/used passthrough. All extracted values are untrusted.
 */

import * as cheerio from "cheerio/slim";
import { describe, expect, it } from "vitest";
import { extractMetadata } from "../../src/core/metadata";

function meta(
  html: string,
  encodings: { declared: string | null; used: string } = { declared: null, used: "utf-8" },
) {
  const $ = cheerio.load(html);
  return extractMetadata($, "https://example.com/page", encodings);
}

describe("metadata extraction", () => {
  it("extracts title and description from head", () => {
    const m = meta(
      '<html><head><title>My Title</title><meta name="description" content="Desc here"></head></html>',
    );
    expect(m.title).toBe("My Title");
    expect(m.description).toBe("Desc here");
    expect(m.trust_level).toBe("untrusted");
    expect(m.source_url).toBe("https://example.com/page");
    expect(m.encoding_used).toBe("utf-8");
  });

  it("extracts canonical resolved against the page URL and rejects non-http schemes", () => {
    const ok = meta('<html><head><link rel="canonical" href="/canonical-path"></head></html>');
    expect(ok.canonical).toBe("https://example.com/canonical-path");
    const bad = meta('<html><head><link rel="canonical" href="javascript:alert(1)"></head></html>');
    expect(bad.canonical).toBeUndefined();
  });

  it("extracts Open Graph site_name and article published_time", () => {
    const m = meta(
      '<html><head><meta property="og:site_name" content="Example Site"><meta property="article:published_time" content="2026-11-30T10:00:00Z"></head></html>',
    );
    expect(m.site_name).toBe("Example Site");
    expect(m.published_time).toBe("2026-11-30T10:00:00Z");
  });

  it("extracts html lang as language and author meta", () => {
    const m = meta('<html lang="de"><head><meta name="author" content="Jane Doe"></head></html>');
    expect(m.language).toBe("de");
    expect(m.author).toBe("Jane Doe");
  });

  it("falls back to valid JSON-LD for title/author/date when meta tags are missing", () => {
    const m = meta(
      `<html><head><script type="application/ld+json">{"headline":"LD Headline","author":{"name":"LD Author"},"datePublished":"2026-01-02"}</script></head></html>`,
    );
    expect(m.title).toBe("LD Headline");
    expect(m.author).toBe("LD Author");
    expect(m.published_time).toBe("2026-01-02");
  });

  it("ignores invalid JSON-LD (malformed JSON, non-object payloads)", () => {
    const m = meta(
      `<html><head><script type="application/ld+json">not json {</script><script type="application/ld+json">42</script><title>Real</title></head></html>`,
    );
    expect(m.title).toBe("Real");
    expect(m.author).toBeUndefined();
  });

  it("prefers head meta over JSON-LD (meta wins when both present)", () => {
    const m = meta(
      `<html><head><title>Meta Title</title><script type="application/ld+json">{"headline":"LD Title"}</script></head></html>`,
    );
    expect(m.title).toBe("Meta Title");
  });

  it("carries the fetch-stage encoding decision (declared vs used)", () => {
    const m = meta("<html><head></head></html>", {
      declared: "windows-1252",
      used: "windows-1252",
    });
    expect(m.encoding_declared).toBe("windows-1252");
    expect(m.encoding_used).toBe("windows-1252");
    const undeclared = meta('<html><head><meta charset="iso-8859-1"></head></html>');
    expect(undeclared.encoding_declared).toBe("iso-8859-1");
    expect(undeclared.encoding_used).toBe("utf-8");
  });

  it("bounds oversized metadata values to 1024 chars", () => {
    const m = meta(`<html><head><title>${"t".repeat(5000)}</title></head></html>`);
    expect((m.title ?? "").length).toBe(1024);
  });

  it("omits empty/whitespace values rather than storing blanks", () => {
    const m = meta(
      '<html><head><title>   </title><meta name="description" content="  "></head></html>',
    );
    expect(m.title).toBeUndefined();
    expect(m.description).toBeUndefined();
  });

  it("never returns trust other than untrusted", () => {
    const m = meta("<html><head><title>x</title></head></html>");
    expect(m.trust_level).toBe("untrusted");
  });
});
