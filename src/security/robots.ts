/**
 * Responsibility: RFC 9309 robots.txt parser, matcher, and fetcher. Per-origin in-memory cache
 * (TTL <= 24h), injectable fetch and SSRF precheck, bounded robots body (500 KiB), redirect
 * handling (<= 5 hops, each SSRF re-validated, rules apply to the initial authority), and the
 * AGENT.md §8.4 status table (200 -> enforce; 4xx -> allow; 5xx/timeout/network -> fail closed
 * unless ROBOTS_POLICY=fail_open_on_unreachable). Matching: case-sensitive paths, longest
 * pattern wins, Allow wins exact ties, '*' wildcard, '$' end-anchor, unreserved %-encoding
 * normalized on both sides. Robots.txt is a politeness control, not legal permission.
 */

const ROBOTS_MAX_BYTES = 500 * 1024;
const ROBOTS_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_ROBOTS_REDIRECTS = 5;
const ROBOTS_TIMEOUT_MS = 5000;
/** The product token Edge Reader presents (§8.4: stable token, never rotated). */
export const PRODUCT_TOKEN = "edgereader";

export interface RobotsResult {
  status: "ok" | "unavailable" | "unreachable";
  allowed: boolean;
  /** The matched rule text, when a rule decided the outcome (for §9 error details). */
  matchedRule?: string;
}

export interface RobotsFetcherConfig {
  robotsPolicy: string;
}

export type SsrfCheckFn = (host: string) => Promise<{ decision: string }>;

/* --------------------------------- parsing --------------------------------- */

interface RobotsRule {
  /** true = Allow, false = Disallow. */
  allow: boolean;
  /** Raw pattern as written (before normalization), kept for error details. */
  pattern: string;
  /** Normalized pattern (unreserved %XX decoded). */
  normalized: string;
  /** Compiled regex anchored at the start; end-anchored only when the pattern ends with $. */
  regex: RegExp;
}

export interface RobotsGroup {
  rules: RobotsRule[];
  /** Crawl-delay hint (seconds) when present; informational only (§8.4). */
  crawlDelay: number | null;
}

/** Decode %XX sequences whose decoded character is unreserved (RFC 9309 normalization). */
function normalizePercentEncoding(input: string): string {
  let out = "";
  let i = 0;
  while (i < input.length) {
    const ch = input.charAt(i);
    if (ch === "%" && /^[\dA-Fa-f]{2}/.test(input.slice(i + 1, i + 3))) {
      const code = Number.parseInt(input.slice(i + 1, i + 3), 16);
      const decoded = String.fromCharCode(code);
      if (/^[A-Za-z0-9._~-]$/.test(decoded)) {
        out += decoded;
        i += 3;
        continue;
      }
      out += input.slice(i, i + 3);
      i += 3;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** Translate a robots pattern into a start-anchored RegExp ('*' wildcard, optional '$' end). */
function compilePattern(pattern: string): RegExp {
  let source = "";
  let anchoredEnd = false;
  let body = pattern;
  if (body.endsWith("$") && !body.endsWith("\\$")) {
    anchoredEnd = true;
    body = body.slice(0, -1);
  }
  for (let i = 0; i < body.length; i++) {
    const ch = body.charAt(i);
    if (ch === "*") {
      source += "[\\s\\S]*";
      continue;
    }
    source += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source}${anchoredEnd ? "$" : ""}`);
}

/**
 * Parse robots.txt (RFC 9309) and return the most specific group for the product token:
 * an exact `User-Agent: EdgeReader` group wins; otherwise all `User-agent: *` groups are
 * merged (deterministic rule order). Directives are case-insensitive; comments (#) stripped.
 */
export function parseRobots(text: string, productToken = PRODUCT_TOKEN): RobotsGroup {
  const groups: { uas: string[]; rules: RobotsRule[]; crawlDelay: number | null }[] = [];
  let current: { uas: string[]; rules: RobotsRule[]; crawlDelay: number | null } | null = null;

  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    const hash = rawLine.indexOf("#");
    const line = (hash === -1 ? rawLine : rawLine.slice(0, hash)).trim();
    if (line === "") continue;
    const colon = line.indexOf(":");
    if (colon === -1) continue; // malformed line: ignored (degraded, not fatal)
    const directive = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();

    if (directive === "user-agent") {
      const ua = value.toLowerCase();
      if (current === null || current.rules.length > 0 || current.crawlDelay !== null) {
        current = { uas: [ua], rules: [], crawlDelay: null };
        groups.push(current);
      } else {
        current.uas.push(ua);
      }
      continue;
    }
    if (current === null) continue; // rules before any user-agent line: ignored per RFC
    if (directive === "allow" || directive === "disallow") {
      if (value === "") continue; // RFC 9309: empty value means "no restriction" (no-op)
      const normalized = normalizePercentEncoding(value);
      try {
        current.rules.push({
          allow: directive === "allow",
          pattern: value,
          normalized,
          regex: compilePattern(normalized),
        });
      } catch {
        // An uncompilable pattern is a parse artifact, not a page failure: skip it.
      }
      continue;
    }
    if (directive === "crawl-delay") {
      const n = Number(value);
      if (Number.isFinite(n) && n >= 0) current.crawlDelay = n;
    }
    // Unknown directives (e.g. sitemap): intentionally ignored.
  }

  const exact = groups.filter((g) => g.uas.includes(productToken));
  if (exact.length > 0) {
    // Exact match: the most specific (longest) UA line wins; equal ones merge deterministically.
    const best = exact.reduce((a, b) =>
      Math.max(...b.uas.map((u) => u.length)) > Math.max(...a.uas.map((u) => u.length)) ? b : a,
    );
    return { rules: best.rules, crawlDelay: best.crawlDelay };
  }
  const star = groups.filter((g) => g.uas.includes("*"));
  return {
    rules: star.flatMap((g) => g.rules),
    crawlDelay: star.find((g) => g.crawlDelay !== null)?.crawlDelay ?? null,
  };
}

/**
 * Match the path (pathname + query, %-normalized) against the group's rules. Longest matching
 * pattern wins; Allow wins an exact tie (§Phase-2 contract). No matching rule -> allowed.
 */
export function matchPath(
  group: RobotsGroup,
  path: string,
): { allowed: boolean; matchedRule: string | null } {
  const normalizedPath = normalizePercentEncoding(path);
  let best: RobotsRule | null = null;
  for (const rule of group.rules) {
    if (!rule.regex.test(normalizedPath)) continue;
    if (best === null || rule.normalized.length > best.normalized.length) {
      best = rule;
      continue;
    }
    if (rule.normalized.length === best.normalized.length && rule.allow) {
      best = rule; // Allow wins the exact tie
    }
  }
  if (best === null) return { allowed: true, matchedRule: null };
  return {
    allowed: best.allow,
    matchedRule: `${best.allow ? "Allow" : "Disallow"}: ${best.pattern}`,
  };
}

/* --------------------------------- the cache --------------------------------- */

export interface RobotsCacheEntry {
  status: "ok" | "unavailable";
  allowedBase: boolean;
  group: RobotsGroup | null;
  cachedAt: number;
}

/** Per-origin robots cache. Entries live at most `ttlMs` (default 24h, AGENT.md Phase 2). */
export class RobotsCache {
  private entries = new Map<string, RobotsCacheEntry>();

  constructor(private readonly ttlMs: number = ROBOTS_CACHE_TTL_MS) {}

  get(origin: string, now: number = Date.now()): RobotsCacheEntry | null {
    const entry = this.entries.get(origin);
    if (entry === undefined) return null;
    if (now - entry.cachedAt > this.ttlMs) {
      this.entries.delete(origin); // expired: lazily evicted on read
      return null;
    }
    return entry;
  }

  set(origin: string, entry: RobotsCacheEntry): void {
    this.entries.set(origin, entry);
  }
}

/** Module-scoped default cache used in production when no cache is injected. */
export const DEFAULT_ROBOTS_CACHE = new RobotsCache();

/* --------------------------------- the fetcher --------------------------------- */

async function readRobotsBodyCapped(
  res: Response,
): Promise<{ text: string } | { overCap: boolean }> {
  const body = res.body;
  if (body === null) return { text: "" };
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > ROBOTS_MAX_BYTES) {
          void reader.cancel().catch(() => undefined);
          return { overCap: true };
        }
        chunks.push(value);
      }
    }
  } catch {
    void reader.cancel().catch(() => undefined);
    return { overCap: true };
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder("utf-8", { fatal: false, ignoreBOM: false }).decode(merged) };
}

/**
 * Fetch + parse + cache robots.txt for `origin` and match `path` (pathname + query).
 * Fail closed on unreachable/over-cap/timeout unless the policy says fail_open_on_unreachable.
 */
export async function fetchRobots(
  origin: string,
  fetchFn: typeof fetch = fetch,
  ssrfCheckFn: SsrfCheckFn = async () => ({ decision: "allow" }),
  config: RobotsFetcherConfig = { robotsPolicy: "fail_closed" },
  cache: RobotsCache | null = null,
  path: string = "/",
): Promise<RobotsResult> {
  const now = Date.now();
  if (cache !== null) {
    const cached = cache.get(origin, now);
    if (cached !== null) {
      if (cached.status === "unavailable") return { status: "unavailable", allowed: true };
      if (cached.group === null) return { status: "ok", allowed: true };
      const verdict = matchPath(cached.group, path);
      return {
        status: "ok",
        allowed: verdict.allowed,
        ...(verdict.matchedRule !== null ? { matchedRule: verdict.matchedRule } : {}),
      };
    }
  }

  const failClosed = (status: "unreachable" | "unavailable"): RobotsResult =>
    status === "unreachable" && config.robotsPolicy !== "fail_open_on_unreachable"
      ? { status: "unreachable", allowed: false }
      : { status: "unavailable", allowed: true };

  let robotsUrl: URL;
  try {
    robotsUrl = new URL("/robots.txt", origin);
    if (robotsUrl.protocol !== "http:" && robotsUrl.protocol !== "https:") {
      return failClosed("unreachable");
    }
  } catch {
    return failClosed("unreachable");
  }

  // Manual redirect loop: <= 5 hops, SSRF re-validated per host, 5s per-hop timeout.
  let current = robotsUrl;
  for (let hop = 0; hop <= MAX_ROBOTS_REDIRECTS; hop++) {
    const decision = await ssrfCheckFn(current.hostname);
    if (decision.decision !== "allow") return failClosed("unreachable");

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ROBOTS_TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetchFn(current.toString(), {
        redirect: "manual",
        signal: controller.signal,
        headers: { "User-Agent": "EdgeReader/1.0 (+https://edge-reader.example/)" },
      });
    } catch {
      clearTimeout(timer);
      return failClosed("unreachable");
    }
    clearTimeout(timer);

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (location !== null) {
        try {
          const next = new URL(location, current);
          if (next.protocol === "http:" || next.protocol === "https:") {
            if (res.body !== null) void res.body.cancel().catch(() => undefined);
            current = next;
            continue;
          }
        } catch {
          // fall through: malformed Location -> unreachable
        }
      }
      if (res.body !== null) void res.body.cancel().catch(() => undefined);
      return failClosed("unreachable");
    }

    if (res.status >= 500) {
      if (res.body !== null) void res.body.cancel().catch(() => undefined);
      return failClosed("unreachable");
    }
    if (res.status >= 400) {
      // RFC 9309: unavailable robots.txt (404 etc.) means no restrictions apply.
      if (res.body !== null) void res.body.cancel().catch(() => undefined);
      if (cache !== null) {
        cache.set(origin, { status: "unavailable", allowedBase: true, group: null, cachedAt: now });
      }
      return { status: "unavailable", allowed: true };
    }

    const read = await readRobotsBodyCapped(res);
    if ("overCap" in read) return failClosed("unreachable");
    const group = parseRobots(read.text);
    const verdict = matchPath(group, path);
    if (cache !== null) {
      cache.set(origin, { status: "ok", allowedBase: true, group, cachedAt: now });
    }
    return {
      status: "ok",
      allowed: verdict.allowed,
      ...(verdict.matchedRule !== null ? { matchedRule: verdict.matchedRule } : {}),
    };
  }
  // More than 5 redirects: unreachable -> fail closed.
  return failClosed("unreachable");
}
