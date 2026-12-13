import { describe, expect, it } from "vitest";
import {
  canonicalize,
  classifyAddress,
  isBlockedHost,
  stripTrailingDots,
} from "../../src/core/url-policy";

describe("url-policy canonicalization", () => {
  it("accepts a public https URL and strips the fragment", () => {
    const r = canonicalize("https://example.com/path#frag");
    expect(r.error).toBeNull();
    expect(r.url?.hash).toBe("");
    expect(r.url?.hostname).toBe("example.com");
  });

  it("rejects credentials", () => {
    expect(canonicalize("https://user:pass@example.com/").error?.code).toBe("INVALID_INPUT");
  });

  it("rejects non-http(s) schemes", () => {
    for (const s of ["file:///etc/passwd", "ftp://example.com", "gopher://x", "ws://x"]) {
      expect(canonicalize(s).error).not.toBeNull();
    }
  });

  it("rejects non-standard ports", () => {
    expect(canonicalize("http://example.com:8080/").error).not.toBeNull();
    expect(canonicalize("https://example.com:443/").error).toBeNull();
  });

  it("rejects localhost and internal suffixes", () => {
    for (const h of ["localhost", "foo.localhost", "printer.local", "db.internal", "nas.lan"]) {
      expect(canonicalize(`http://${h}/`).error).not.toBeNull();
    }
  });

  it("rejects single-label hosts by default", () => {
    expect(canonicalize("http://intranet/").error).not.toBeNull();
    expect(canonicalize("http://intranet/", true).error).toBeNull();
  });

  // F5: WHATWG parsing preserves a trailing dot on DNS names, so policy must
  // run on the dot-stripped form or these bypass the blocklists above while
  // still resolving to the blocked host.
  it("rejects trailing-dot blocked hosts", () => {
    for (const h of [
      "localhost.",
      "sub.localhost.",
      "printer.local.",
      "db.internal.",
      "nas.lan.",
      "localhost..",
    ]) {
      expect(canonicalize(`http://${h}/`).error?.code).toBe("INVALID_INPUT");
    }
  });

  it("normalizes a trailing-dot public host to the stripped canonical host", () => {
    const r = canonicalize("https://example.com./path");
    expect(r.error).toBeNull();
    expect(r.url?.hostname).toBe("example.com");
    expect(r.url?.origin).toBe("https://example.com");
  });

  it("returns the WHATWG-normalized public address after removing root dots", () => {
    const result = canonicalize("http://0x5d.184.216.34../path");
    expect(result.error).toBeNull();
    expect(result.url?.hostname).toBe("93.184.216.34");
  });

  it("rejects empty-label hosts", () => {
    for (const u of ["https://example..com/", "https://.example.com/", "https://./"]) {
      expect(canonicalize(u).error?.code).toBe("INVALID_INPUT");
    }
  });

  it("still blocks numeric and trailing-dot IP forms", () => {
    for (const u of ["http://127.0.0.1./", "http://2130706433/", "http://0x7f.0.0.1/"]) {
      expect(canonicalize(u).error?.code).toBe("INVALID_INPUT");
    }
    expect(classifyAddress("127.0.0.1.")).toBe("blocked");
    expect(classifyAddress("93.184.216.34.")).toBe("public");
  });

  it("isBlockedHost applies the same trailing-dot policy", () => {
    expect(isBlockedHost(new URL("http://localhost./"))).toBe(true);
    expect(isBlockedHost(new URL("http://sub.localhost./"))).toBe(true);
    expect(isBlockedHost(new URL("http://example.com./"))).toBe(false);
    expect(stripTrailingDots("example.com...")).toBe("example.com");
  });

  it("rejects a trailing-dot single-label host by default", () => {
    expect(canonicalize("http://intranet./").error?.code).toBe("INVALID_INPUT");
    const allowed = canonicalize("http://intranet./", true);
    expect(allowed.error).toBeNull();
    expect(allowed.url?.hostname).toBe("intranet");
  });
});

describe("url-policy IP classification", () => {
  const blocked4 = [
    "0.0.0.0",
    "10.1.2.3",
    "100.64.0.1",
    "127.0.0.1",
    "169.254.169.254",
    "172.16.5.5",
    "192.0.0.1",
    "192.0.2.7",
    "192.168.1.1",
    "198.18.0.1",
    "198.51.100.1",
    "203.0.113.9",
    "224.0.0.1",
    "240.0.0.1",
    "255.255.255.255",
  ];
  for (const ip of blocked4) {
    it(`blocks IPv4 ${ip}`, () => {
      expect(classifyAddress(ip)).toBe("blocked");
      expect(canonicalize(`http://${ip}/`).error).not.toBeNull();
    });
  }

  const blocked6 = [
    "::1",
    "::",
    "::ffff:127.0.0.1",
    "100::1",
    "2001:0:1::1",
    "2001:2::1",
    "2001:db8::1",
    "2002:7f00:1::",
    "fc00::1",
    "fd12::1",
    "fe80::1",
    "ff02::1",
    "64:ff9b::1",
  ];
  for (const ip of blocked6) {
    it(`blocks IPv6 ${ip}`, () => {
      expect(classifyAddress(ip)).toBe("blocked");
      expect(canonicalize(`http://[${ip}]/`).error).not.toBeNull();
    });
  }

  it("allows public addresses", () => {
    expect(classifyAddress("93.184.216.34")).toBe("public");
    expect(classifyAddress("2606:2800:220:1::1")).toBe("public");
    expect(canonicalize("https://93.184.216.34/").error).toBeNull();
  });
});

describe("url-policy parser differentials", () => {
  for (const inp of ["2130706433", "0x7f.0.0.1", "0177.0.0.1", "127.1", "0x7f.1"]) {
    it(`blocks legacy IPv4 ${inp}`, () => {
      expect(canonicalize(`http://${inp}/`).error).not.toBeNull();
    });
  }
  for (const inp of ["[::ffff:127.0.0.1]", "[2002:7f00:1::]", "[2001::1]"]) {
    it(`blocks IPv6 ${inp}`, () => {
      expect(canonicalize(`http://${inp}/`).error).not.toBeNull();
    });
  }

  it("pins canonical hostname via WHATWG", () => {
    expect(new URL("http://2130706433/").hostname).toBe("127.0.0.1");
    expect(new URL("http://0x7f.0.0.1/").hostname).toBe("127.0.0.1");
  });

  it("requires scheme/port agreement", () => {
    expect(canonicalize("https://example.com:80/").error).not.toBeNull();
    expect(canonicalize("http://example.com:443/").error).not.toBeNull();
    expect(canonicalize("http://example.com:80/").error).toBeNull();
    expect(canonicalize("https://example.com:443/").error).toBeNull();
    expect(canonicalize("https://example.com/").error).toBeNull();
  });

  it("classifies IPv4-compatible and malformed IPv6 as blocked (fail closed)", () => {
    expect(classifyAddress("::7f00:1")).toBe("blocked");
    expect(classifyAddress("::127.0.0.1")).toBe("blocked");
    expect(classifyAddress("0:0:0:0:0:0:7f00:1")).toBe("blocked");
    expect(classifyAddress("2001:-1::1")).toBe("blocked");
    expect(classifyAddress("::1:0:0:0:0")).toBe("public");
  });
});
