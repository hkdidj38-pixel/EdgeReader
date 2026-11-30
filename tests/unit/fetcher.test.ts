import { describe, expect, it } from "vitest";
import { fetchPage } from "../../src/core/fetcher";

describe("fetcher", () => {
  it("happy path", async () => {
    const fetchFn = async () =>
      new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } });
    const r = await fetchPage("http://example.com/", fetchFn as typeof fetch);
    expect("html" in r).toBe(true);
  });
});
