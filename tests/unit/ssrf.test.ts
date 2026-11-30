import { describe, expect, it } from "vitest";
import { ssrfCheck } from "../../src/security/ssrf";

describe("ssrf", () => {
  it("public only allows", async () => {
    const resolver = {
      resolve4: (_h: string, cb: (err: Error | null, addrs: string[]) => void) =>
        cb(null, ["93.184.216.34"]),
      resolve6: (_h: string, cb: (err: Error | null, addrs: string[]) => void) => cb(null, []),
    };
    const r = await ssrfCheck("example.com", resolver);
    expect(r.decision).toBe("allow");
  });
  it("private only denies", async () => {
    const resolver = {
      resolve4: (_h: string, cb: (err: Error | null, addrs: string[]) => void) =>
        cb(null, ["127.0.0.1"]),
      resolve6: (_h: string, cb: (err: Error | null, addrs: string[]) => void) => cb(null, []),
    };
    const r = await ssrfCheck("example.com", resolver);
    expect(r.decision).toBe("deny");
  });
  it("mixed denies", async () => {
    const resolver = {
      resolve4: (_h: string, cb: (err: Error | null, addrs: string[]) => void) =>
        cb(null, ["93.184.216.34", "127.0.0.1"]),
      resolve6: (_h: string, cb: (err: Error | null, addrs: string[]) => void) => cb(null, []),
    };
    const r = await ssrfCheck("example.com", resolver);
    expect(r.decision).toBe("deny");
    expect(r.reason).toBe("MIXED_ANSWERS");
  });
  it("empty denies", async () => {
    const resolver = {
      resolve4: (_h: string, cb: (err: Error | null, addrs: string[]) => void) => cb(null, []),
      resolve6: (_h: string, cb: (err: Error | null, addrs: string[]) => void) => cb(null, []),
    };
    const r = await ssrfCheck("example.com", resolver);
    expect(r.decision).toBe("deny");
    expect(r.reason).toBe("EMPTY_ANSWERS");
  });
  it("dns error denies", async () => {
    const resolver = {
      resolve4: (_h: string, cb: (err: Error | null, addrs: string[]) => void) =>
        cb(new Error("fail"), []),
      resolve6: (_h: string, cb: (err: Error | null, addrs: string[]) => void) =>
        cb(new Error("fail"), []),
    };
    const r = await ssrfCheck("example.com", resolver);
    expect(r.decision).toBe("deny");
  });
});
