import { describe, expect, it, vi } from "vitest";
import { canonicalize } from "../../src/core/url-policy";

describe("ssrf bypass", () => {
  it("no fetch calls", () => {
    const spy = vi.spyOn(globalThis, "fetch");
    const inputs = ["http://2130706433/", "http://127.0.0.1/", "http://[::ffff:127.0.0.1]/"];
    for (const i of inputs) canonicalize(i);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
