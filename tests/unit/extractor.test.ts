import * as cheerio from "cheerio/slim";
import { describe, expect, it } from "vitest";
import { extractSelectors } from "../../src/core/extractor";

const $ = cheerio.load(
  '<html><body><div class="a"><p>one</p><p>two</p></div><span id="s">three</span></body></html>',
);

describe("extractor", () => {
  it("extracts text for a selector", () => {
    const r = extractSelectors($, ["div.a p"]);
    expect(r.results[0]?.matches).toHaveLength(2);
    expect(r.results[0]?.matches[0]?.text).toBe("one");
  });

  it("reports invalid selectors without throwing", () => {
    const r = extractSelectors($, ["###bad"]);
    expect(r.results[0]?.error).toBe("INVALID_SELECTOR");
  });

  it("reports overly long selectors", () => {
    const r = extractSelectors($, ["a".repeat(1001)]);
    expect(r.results[0]?.error).toBe("SELECTOR_TOO_LONG");
  });

  it("respects max_results", () => {
    const r = extractSelectors($, ["p"], 1);
    expect(r.results[0]?.matches.length).toBe(1);
    expect(r.truncated).toBe(true);
  });
});
