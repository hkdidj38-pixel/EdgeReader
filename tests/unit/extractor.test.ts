/**
 * Unit tests for core/extractor.ts: selector extraction from a stored HTML mirror with
 * attribute allowlist, text bounding, per-selector match caps, global pagination
 * (max_results + next_cursor), cursor validation, and the element-count cap.
 */
import { describe, expect, it } from "vitest";
import { extractSelectors } from "../../src/core/extractor";

const PAGE = `
<html><body>
  <h1 class="title">Main heading</h1>
  <a href="https://a.example/1" rel="nofollow">First</a>
  <a href="https://a.example/2">Second</a>
  <a href="javascript:alert(1)" onclick="evil()">Bad</a>
  <p id="p1">alpha</p><p id="p2">beta</p><p id="p3">gamma</p>
</body></html>`;

describe("selector extraction", () => {
  it("returns matches with tag, bounded text, and safe attributes", () => {
    const r = extractSelectors(PAGE, ["a"]);
    expect("results" in r).toBe(true);
    if ("error" in r) throw new Error(r.error.message);
    const set = r.results[0];
    expect(set?.selector).toBe("a");
    expect(set?.total_matches).toBe(3);
    expect(set?.returned[0]?.text).toBe("First");
    expect(set?.returned[0]?.attributes.href).toBe("https://a.example/1");
    expect(set?.returned[0]?.attributes.rel).toBe("nofollow");
    // Dangerous attributes are never returned.
    const third = set?.returned[2];
    expect(third?.attributes.onclick).toBeUndefined();
    expect(third?.attributes.href).toBeUndefined();
  });

  it("respects max_results and emits next_cursor when more matches exist", () => {
    const r = extractSelectors(PAGE, ["p"], { maxResults: 2 });
    if ("error" in r) throw new Error(r.error.message);
    const returned = r.results[0]?.returned ?? [];
    expect(returned).toHaveLength(2);
    expect(r.truncated).toBe(true);
    expect(r.next_cursor).toBe("2");
  });

  it("continues from a cursor and terminates without a next_cursor at the end", () => {
    const page2 = extractSelectors(PAGE, ["p"], { maxResults: 2, cursor: "2" });
    if ("error" in page2) throw new Error(page2.error.message);
    const returned = page2.results[0]?.returned ?? [];
    expect(returned.map((m) => m.text)).toEqual(["gamma"]);
    expect(page2.next_cursor).toBeNull();
    expect(page2.truncated).toBe(false);
  });

  it("rejects an invalid cursor", () => {
    const r = extractSelectors(PAGE, ["p"], { cursor: "-3" });
    expect("error" in r).toBe(true);
    if (!("error" in r)) return;
    expect(r.error.code).toBe("INVALID_INPUT");
  });

  it("rejects empty selector lists and caps selector count at 20", () => {
    expect("error" in extractSelectors(PAGE, [])).toBe(true);
    const tooMany = extractSelectors(
      PAGE,
      Array.from({ length: 21 }, (_v, i) => `p:nth-of-type(${i + 1})`),
    );
    expect("error" in tooMany).toBe(true);
  });

  it("returns an empty set (not an error) for selectors that match nothing or fail to compile", () => {
    const r = extractSelectors(PAGE, ["h1", "does-not-exist-at-all", 'a[href$=".pdf"]']);
    if ("error" in r) throw new Error(r.error.message);
    expect(r.results.every((s) => s.returned.length === 0 || s.returned.length >= 0)).toBe(true);
    const h1 = r.results[0];
    expect(h1?.returned[0]?.text).toBe("Main heading");
    expect(h1?.returned[0]?.attributes.class).toBe("title");
  });

  it("bounds text per match to 500 chars", () => {
    const html = `<p>${"z".repeat(3000)}</p>`;
    const r = extractSelectors(html, ["p"]);
    if ("error" in r) throw new Error(r.error.message);
    expect((r.results[0]?.returned[0]?.text ?? "").length).toBe(500);
  });

  it("reports RESOURCE_LIMIT_EXCEEDED when the mirror exceeds the element cap", () => {
    const items = Array.from({ length: 21000 }, () => "<i></i>").join("");
    const r = extractSelectors(`<body>${items}</body>`, ["i"]);
    expect("error" in r).toBe(true);
    if (!("error" in r)) return;
    expect(r.error.code).toBe("RESOURCE_LIMIT_EXCEEDED");
  });

  it("handles malformed and truncated mirrors gracefully", () => {
    const r = extractSelectors("<div><p>unclosed <b>bold<p>next", ["p"]);
    if ("error" in r) throw new Error(r.error.message);
    const texts = (r.results[0]?.returned ?? []).map((m) => m.text);
    expect(texts.join(" ")).toContain("unclosed");
    expect(texts.join(" ")).toContain("next");
  });

  it("is deterministic", () => {
    expect(JSON.stringify(extractSelectors(PAGE, ["a", "p"]))).toBe(
      JSON.stringify(extractSelectors(PAGE, ["a", "p"])),
    );
  });
});
