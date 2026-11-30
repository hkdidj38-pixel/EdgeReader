import { describe, expect, it } from "vitest";
import { canonicalize } from "../../src/core/url-policy";

describe("url-policy fidelity", () => {
  it("pins canonical hostname", () => {
    expect(new URL("http://2130706433/").hostname).toBe("127.0.0.1");
    expect(new URL("http://0x7f.0.0.1/").hostname).toBe("127.0.0.1");
    expect(new URL("http://[::ffff:127.0.0.1]/").hostname).toBe("[::ffff:7f00:1]");
  });
});

describe("parser differentials", () => {
  for (const inp of ["2130706433", "0x7f.0.0.1", "0177.0.0.1", "127.1", "0x7f.1"]) {
    it(`blocks ${inp}`, () => {
      const r = canonicalize(`http://${inp}/`);
      expect(r.error).not.toBeNull();
    });
  }
  for (const inp of ["[::ffff:127.0.0.1]", "[2002:7f00:1::]", "[2001::1]"]) {
    it(`blocks ${inp}`, () => {
      const r = canonicalize(`http://${inp}/`);
      expect(r.error).not.toBeNull();
    });
  }
});

describe("classifyAddress", () => {
  it("blocks localhost", () => {
    expect(canonicalize("http://localhost/").error).not.toBeNull();
  });
});
