import { describe, expect, it, vi } from "vitest";
import { canonicalize } from "../../src/core/url-policy";
import { ssrfCheck } from "../../src/security/ssrf";

describe("ssrf bypass attempts", () => {
  it("blocks parser-differential hosts without fetching", () => {
    const spy = vi.spyOn(globalThis, "fetch");
    const inputs = [
      "http://2130706433/",
      "http://0x7f.0.0.1/",
      "http://0177.0.0.1/",
      "http://127.1/",
      "http://0x7f.1/",
      "http://[::ffff:127.0.0.1]/",
      "http://[2002:7f00:1::]/",
      "http://169.254.169.254/latest/meta-data/",
      "http://localhost/",
      "http://foo.internal/",
    ];
    for (const i of inputs) {
      expect(canonicalize(i).error).not.toBeNull();
    }
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("denies mixed public/private DNS answers", async () => {
    const resolver = {
      resolve4: (_h: string, cb: (e: Error | null, a: string[]) => void) =>
        cb(null, ["93.184.216.34", "10.0.0.1"]),
      resolve6: (_h: string, cb: (e: Error | null, a: string[]) => void) => cb(null, []),
    };
    const r = await ssrfCheck("rebind.example", resolver);
    expect(r.decision).toBe("deny");
    expect(r.reason).toBe("MIXED_ANSWERS");
  });

  it("denies empty DNS answers", async () => {
    const resolver = {
      resolve4: (_h: string, cb: (e: Error | null, a: string[]) => void) => cb(null, []),
      resolve6: (_h: string, cb: (e: Error | null, a: string[]) => void) => cb(null, []),
    };
    const r = await ssrfCheck("empty.example", resolver);
    expect(r.reason).toBe("EMPTY_ANSWERS");
  });
});
