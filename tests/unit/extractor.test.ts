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

  // Regression (css-what stack-exhaustion advisories, npm audit moderate):
  // deeply nested selectors must never crash the process. The extractor
  // length-caps before querying and catches selector-engine throws
  // per-selector; verified empirically that >cap nesting raises a
  // catchable RangeError in css-what 6.x and at-cap nesting completes.
  it("deeply nested selector at the length cap completes without throwing", () => {
    const nested = ":not(".repeat(160) + "p" + ")".repeat(160);
    expect(nested.length).toBeLessThanOrEqual(1000);
    const r = extractSelectors($, [nested]);
    expect(r.results[0]?.error).toBeUndefined();
    expect(r.results[0]?.matches.length).toBeGreaterThan(0);
  });

  it("deeply nested selector beyond the length cap is rejected pre-query", () => {
    const nested = ":not(".repeat(500) + "p" + ")".repeat(500);
    expect(nested.length).toBeGreaterThan(1000);
    const r = extractSelectors($, [nested]);
    expect(r.results[0]?.error).toBe("SELECTOR_TOO_LONG");
  });

  it("respects max_results", () => {
    const r = extractSelectors($, ["p"], 1);
    expect(r.results[0]?.matches.length).toBe(1);
    expect(r.truncated).toBe(true);
  });
});
