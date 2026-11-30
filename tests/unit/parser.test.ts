import { describe, expect, it } from "vitest";
import { parseHtml } from "../../src/core/parser";

describe("parser", () => {
  it("parses", () => {
    const r = parseHtml("<html><body><p>hi</p></body></html>");
    expect("root" in r).toBe(true);
  });
});
