/**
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

function hasControlOrBackslash(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 92 || (c >= 0 && c <= 0x1f)) return true;
  }
  return false;
}

export function classifyAddress(ip: string): "public" | "blocked" {
  let host = ip.trim();
  // strip brackets / zone
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  host = host.split("%")[0] ?? host;
  // IPv4
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    for (const c of IPV4_BLOCKED) if (inCidr4(host, c)) return "blocked";
    return "public";
  }
  // IPv4-mapped / embedded handling for IPv6
  const lower = host.toLowerCase();
  // reject IPv4-mapped
  if (lower.startsWith("::ffff:")) return "blocked";
  // 6to4
  if (lower.startsWith("2002:")) return "blocked";
  // Teredo
  if (lower.startsWith("2001:0:") || lower.startsWith("2001::")) return "blocked";
  // IPv6 special ranges (prefix checks)
  // simple prefix
  if (lower === "::1" || lower === "::") return "blocked";
  if (
    lower.startsWith("fe80") ||
    lower.startsWith("fe9") ||
    lower.startsWith("fea") ||
    lower.startsWith("feb")
  )
    return "blocked";
  if (lower.startsWith("fc") || lower.startsWith("fd")) return "blocked";
  if (lower.startsWith("ff")) return "blocked";
  if (lower.startsWith("100:")) return "blocked";
  if (lower.startsWith("2001:db8")) return "blocked";
  if (lower.startsWith("2001:2:")) return "blocked";
  if (lower.startsWith("64:ff9b:")) return "blocked";
  // NAT64 embedded ipv4 classification: 64:ff9b::/96
  return "public";
}

export function isBlockedHost(url: URL): boolean {
  const host = url.hostname;
  if (host === "") return true;
  if (hasControlOrBackslash(host)) return true;
  const lower = host.toLowerCase();
  if (lower === "localhost" || lower.endsWith(".localhost")) return true;
  for (const s of BLOCKED_SUFFIXES) if (lower.endsWith(s)) return true;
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
  if (port !== "" && port !== "80" && port !== "443") {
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
  // rebuild canonical url
  const canonical = new URL(url.toString());
  canonical.hash = "";
  return { url: canonical, error: null };
}
