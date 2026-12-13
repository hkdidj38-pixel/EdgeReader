/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Responsibility: WHATWG URL parsing, canonicalization, host and IP classification. Pure, no IO.
 */

import type { ApiError } from "../types/index";

export type CanonicalUrl = URL;

export interface UrlPolicyResult {
  url: URL | null;
  error: ApiError | null;
}

const BLOCKED_SUFFIXES = [".localhost", ".local", ".internal", ".lan"];

function makeError(code: string, message: string): ApiError {
  return { code, message, request_id: "", retryable: false };
}

function ipToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d+$/.test(p)) return null;
    const v = Number(p);
    if (v < 0 || v > 255) return null;
    n = (n << 8) | v;
  }
  return n >>> 0;
}

function inCidr4(ip: string, cidr: string): boolean {
  const [base, bits] = cidr.split("/");
  const ipN = ipToInt(ip);
  const baseN = ipToInt(base ?? "");
  if (ipN === null || baseN === null) return false;
  const mask = bits === "32" ? 0xffffffff : (0xffffffff << (32 - Number(bits))) >>> 0;
  return (ipN & mask) === (baseN & mask);
}

function ipv6ToBytes(ip: string): Uint8Array | null {
  // Parse IPv6 address to 16 bytes. Handles compressed :: notation and embedded IPv4.
  const bytes = new Uint8Array(16);

  // Check for embedded IPv4 (last 32 bits)
  let ipv6Part = ip;
  let embeddedIPv4: number[] | null = null;
  const lastColon = ip.lastIndexOf(":");
  if (lastColon > 0) {
    const possibleIPv4 = ip.slice(lastColon + 1);
    if (possibleIPv4.includes(".")) {
      const ipv4Parts = possibleIPv4.split(".");
      if (ipv4Parts.length === 4) {
        let valid = true;
        const octets: number[] = [];
        for (const p of ipv4Parts) {
          const n = Number.parseInt(p, 10);
          if (Number.isNaN(n) || n < 0 || n > 255) {
            valid = false;
            break;
          }
          octets.push(n);
        }
        if (valid) {
          embeddedIPv4 = octets;
          ipv6Part = ip.slice(0, lastColon + 1); // keep trailing colon
        }
      }
    }
  }

  // Parse IPv6 part (without embedded IPv4)
  // Handle :: by finding the double colon in the original string
  const doubleColonPos = ipv6Part.indexOf("::");
  let leftPart = "";
  let rightPart = "";
  if (doubleColonPos !== -1) {
    leftPart = ipv6Part.slice(0, doubleColonPos);
    rightPart = ipv6Part.slice(doubleColonPos + 2);
  } else {
    leftPart = ipv6Part;
    rightPart = "";
  }

  const leftHextets = leftPart === "" ? [] : leftPart.split(":").filter((p) => p !== "");
  const rightHextets = rightPart === "" ? [] : rightPart.split(":").filter((p) => p !== "");

  const hextets: number[] = [];
  // Strict hextet validation: parseInt alone accepts leading sign/space
  // remnants ("-1" parsed as a negative hextet) and trailing junk, which
  // previously let malformed IPv6 classify as "public" (fail-open).
  const parseHextet = (part: string): number | null => {
    if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return null;
    return Number.parseInt(part, 16);
  };
  // Parse left hextets
  for (const part of leftHextets) {
    const val = parseHextet(part);
    if (val === null) return null;
    hextets.push(val);
  }
  const leftCount = hextets.length;
  // Parse right hextets
  for (const part of rightHextets) {
    const val = parseHextet(part);
    if (val === null) return null;
    hextets.push(val);
  }

  const embeddedHextets = embeddedIPv4 ? 2 : 0;
  const totalHextets = hextets.length + embeddedHextets;

  // Expand ::
  let expanded: number[] = [];
  if (doubleColonPos !== -1) {
    const zerosNeeded = 8 - totalHextets;
    if (zerosNeeded < 0) return null;
    // Before ::
    for (let i = 0; i < leftCount; i++) {
      const h = hextets[i];
      if (h === undefined) return null;
      expanded.push(h);
    }
    // Zeros
    for (let i = 0; i < zerosNeeded; i++) expanded.push(0);
    // After ::
    for (let i = leftCount; i < hextets.length; i++) {
      const h = hextets[i];
      if (h === undefined) return null;
      expanded.push(h);
    }
  } else {
    // No :: - must have exactly 8 hextets total
    if (totalHextets !== 8) return null;
    expanded = [...hextets];
  }

  // Append embedded IPv4 as two hextets
  if (embeddedIPv4) {
    const e0 = embeddedIPv4[0];
    const e1 = embeddedIPv4[1];
    const e2 = embeddedIPv4[2];
    const e3 = embeddedIPv4[3];
    if (e0 === undefined || e1 === undefined || e2 === undefined || e3 === undefined) return null;
    expanded.push((e0 << 8) | e1);
    expanded.push((e2 << 8) | e3);
  }

  if (expanded.length !== 8) return null;

  // Convert to bytes
  for (let i = 0; i < 8; i++) {
    const val = expanded[i];
    if (val === undefined) return null;
    bytes[i * 2] = (val >> 8) & 0xff;
    bytes[i * 2 + 1] = val & 0xff;
  }

  return bytes;
}

function inCidr6(ip: string, cidr: string): boolean {
  const cidrParts = cidr.split("/");
  const base = cidrParts[0];
  const bitsStr = cidrParts[1];
  if (base === undefined || bitsStr === undefined) return false;
  const bits = Number(bitsStr);
  if (bits < 0 || bits > 128) return false;
  const ipBytes = ipv6ToBytes(ip);
  const baseBytes = ipv6ToBytes(base);
  if (!ipBytes || !baseBytes) return false;
  const fullBytes = Math.floor(bits / 8);
  const partialBits = bits % 8;
  if (fullBytes > 16) return false;
  for (let i = 0; i < fullBytes; i++) {
    const ipByte = ipBytes[i];
    const baseByte = baseBytes[i];
    if (ipByte === undefined || baseByte === undefined) return false;
    if (ipByte !== baseByte) return false;
  }
  if (partialBits > 0) {
    if (fullBytes >= 16) return false;
    const ipByte = ipBytes[fullBytes];
    const baseByte = baseBytes[fullBytes];
    if (ipByte === undefined || baseByte === undefined) return false;
    const mask = 0xff << (8 - partialBits);
    if ((ipByte & mask) !== (baseByte & mask)) return false;
  }
  return true;
}

const IPV4_BLOCKED = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/4",
  "240.0.0.0/4",
  "255.255.255.255/32",
];

const IPV6_BLOCKED = [
  "::1/128",
  "::/128",
  // IPv4-compatible ::/96 (deprecated): ::127.0.0.1 etc. encode an IPv4
  // address in the low 32 bits and must never classify as public.
  "::/96",
  "::ffff:0:0/96",
  "100::/64",
  "2001::/32",
  "2001:2::/48",
  "2001:db8::/32",
  "2002::/16",
  "fc00::/7",
  "fe80::/10",
  "ff00::/8",
  "64:ff9b::/96",
  "64:ff9b:1::/48",
];

function hasControlOrBackslash(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 92 || (c >= 0 && c <= 0x1f)) return true;
  }
  return false;
}

/**
 * Strip trailing root dots from a DNS name ("example.com." -> "example.com").
 * WHATWG URL parsing preserves a trailing dot on names, so policy checks
 * must run against the dot-stripped form or "localhost." / "x.local." bypass
 * suffix blocklists while still resolving to the blocked host.
 */
export function stripTrailingDots(host: string): string {
  let end = host.length;
  while (end > 0 && host[end - 1] === ".") end--;
  return host.slice(0, end);
}

export function classifyAddress(ip: string): "public" | "blocked" {
  let host = ip.trim();
  // strip brackets / zone
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  host = host.split("%")[0] ?? host;
  host = stripTrailingDots(host);
  // IPv4
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    for (const c of IPV4_BLOCKED) if (inCidr4(host, c)) return "blocked";
    return "public";
  }
  // IPv6 - use proper CIDR matching for all special-use ranges.
  // Fail closed: a colon-containing string that does not parse as IPv6 is
  // an intended IP literal we cannot classify, never "public".
  if (host.includes(":")) {
    if (ipv6ToBytes(host) === null) return "blocked";
    for (const c of IPV6_BLOCKED) if (inCidr6(host, c)) return "blocked";
    return "public";
  }
  return "public";
}

export function isBlockedHost(url: URL): boolean {
  const host = stripTrailingDots(url.hostname.toLowerCase());
  if (host === "") return true;
  if (hasControlOrBackslash(host)) return true;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  for (const s of BLOCKED_SUFFIXES) if (host.endsWith(s)) return true;
  // single label
  // handled in canonicalize with config; here just classify IP
  if (classifyAddress(host) === "blocked") return true;
  return false;
}

export function canonicalize(
  input: string,
  allowSingleLabelHosts = false,
): { url: URL | null; error: ApiError | null } {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return { url: null, error: makeError("INVALID_INPUT", "Invalid URL") };
  }
  if (url.username !== "" || url.password !== "") {
    return { url: null, error: makeError("INVALID_INPUT", "Credentials not allowed") };
  }
  const scheme = url.protocol.toLowerCase();
  if (scheme !== "http:" && scheme !== "https:") {
    return { url: null, error: makeError("INVALID_INPUT", "Unsupported scheme") };
  }
  const port = url.port;
  // Scheme/port must agree: http only on 80, https only on 443 (WHATWG
  // drops the scheme-default port, so "" is allowed for both). Allowing
  // either port on either scheme invited protocol confusion.
  if (
    port !== "" &&
    !((scheme === "http:" && port === "80") || (scheme === "https:" && port === "443"))
  ) {
    return { url: null, error: makeError("INVALID_INPUT", "Non-standard port") };
  }
  // hostname checks
  let host = url.hostname;
  // strip brackets for IPv6 already in hostname; zone id
  if (host.startsWith("[") && host.endsWith("]")) {
    // strip zone id inside
    host = host.slice(1, -1);
    host = host.split("%")[0] ?? host;
    host = `[${host}]`;
  }
  // control chars / backslashes
  if (host === "" || hasControlOrBackslash(host)) {
    return { url: null, error: makeError("INVALID_INPUT", "Invalid host") };
  }
  // Trailing-dot normalization (names only; IPv6 literals contain ":").
  // "localhost.", "sub.localhost.", "host.local." must face the same policy
  // as their dot-stripped forms, and the canonical URL carries the stripped
  // host so DNS/robots/origin derivation downstream cannot diverge.
  const isIpv6Literal = host.includes(":");
  if (!isIpv6Literal) {
    const stripped = stripTrailingDots(host);
    if (stripped === "") {
      return { url: null, error: makeError("INVALID_INPUT", "Invalid host") };
    }
    // Empty labels ("example..com", ".example.com") are not valid DNS names.
    if (stripped.split(".").some((label) => label === "")) {
      return { url: null, error: makeError("INVALID_INPUT", "Invalid host") };
    }
    if (stripped !== host) {
      // The setter applies WHATWG host normalization (including legacy IPv4).
      // An invalid assignment is ignored, so fail closed if the host is unchanged.
      url.hostname = stripped;
      if (url.hostname === host) {
        return { url: null, error: makeError("INVALID_INPUT", "Invalid host") };
      }
      host = url.hostname;
    }
  }
  const lowerHost = host.toLowerCase().replace(/^\[|\]$/g, "");
  // localhost suffixes
  if (
    lowerHost === "localhost" ||
    lowerHost.endsWith(".localhost") ||
    lowerHost.endsWith(".local") ||
    lowerHost.endsWith(".internal") ||
    lowerHost.endsWith(".lan")
  ) {
    return { url: null, error: makeError("INVALID_INPUT", "Blocked host") };
  }
  // single label
  const hostForLabel = host.replace(/^\[|\]$/g, "");
  if (!hostForLabel.includes(".") && !allowSingleLabelHosts) {
    // but IP literals like 127.0.0.1 have dots; single label host without dot
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(hostForLabel) && !hostForLabel.includes(":")) {
      return { url: null, error: makeError("INVALID_INPUT", "Single-label host") };
    }
  }
  // IP classification
  if (classifyAddress(host) === "blocked") {
    return { url: null, error: makeError("INVALID_INPUT", "Blocked IP") };
  }
  url.hash = "";
  return { url, error: null };
}
