import { describe, expect, it } from "vitest";
import { fetchRobots } from "../../src/security/robots";

describe("robots", () => {
  it("404 allows", async () => {
    const fetchFn = async () => new Response("", { status: 404 });
    const r = await fetchRobots("http://example.com", fetchFn as typeof fetch);
    expect(r.allowed).toBe(true);
    expect(r.status).toBe("unavailable");
  });
});
