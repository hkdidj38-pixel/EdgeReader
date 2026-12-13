/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Responsibility: RFC 9309 robots.txt parsing, group selection, path matching, and a
 * per-origin cache. Robots are fetched through core/fetcher in "robots" mode so no
 * recursive robots check occurs and no second fetch path exists.
 *
 * robots.txt is a crawler-politeness control, NOT legal permission or access
 * authorization (RFC 9309 §1). An unavailable robots file is never silently treated
 * as permission: 4xx → allow + "unavailable"; 5xx/timeout/network → fail closed
 * unless ROBOTS_POLICY=fail_open_on_unreachable.
 */

import { type FetchOptions, fetchPage } from "../core/fetcher";

export const ROBOTS_USER_AGENT = "EdgeReader";

export interface RobotsGroup {
  agents: string[];
  allow: string[];
  disallow: string[];
}

export interface RobotsResult {
  status: "ok" | "unavailable" | "unreachable";
  allowed: boolean;
  matchedRule: string | null;
  crawlDelay: number | null;
}

interface CacheEntry {
  groups: RobotsGroup[];
  status: "ok" | "unavailable";
  crawlDelay: number | null;
  expiresAt: number;
}

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const ROBOTS_MAX_BYTES = 500 * 1024;
/** Compressed robots.txt transfer cap applied at the fetcher, before decompression. */
export const ROBOTS_MAX_COMPRESSED_BYTES = 512 * 1024;
/**
 * Hard bound on cached origins. Without it the cache grows by one entry per
 * distinct origin for the process lifetime (24 h TTLs are only reaped when
 * the same origin is revisited). Insertion sweeps expired entries first,
 * then evicts oldest-first (Map insertion order).
 */
export const ROBOTS_MAX_CACHE_ENTRIES = 512;
const cache = new Map<string, CacheEntry>();

function setCacheEntry(origin: string, entry: CacheEntry): void {
  if (!cache.has(origin) && cache.size >= ROBOTS_MAX_CACHE_ENTRIES) {
    const now = Date.now();
    for (const [key, existing] of cache) {
      if (existing.expiresAt <= now) cache.delete(key);
    }
    while (cache.size >= ROBOTS_MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next();
      if (oldest.done) break;
      cache.delete(oldest.value);
    }
  }
  cache.set(origin, entry);
}

/** Test/observability helper: number of cached origins. */
export function robotsCacheSize(): number {
  return cache.size;
}

/** Decode %XX sequences safely; leaves malformed sequences untouched. */
function normalizePercent(input: string): string {
  return input.replace(/%([0-9A-Fa-f]{2})/g, (_m, hex: string) => {
    const code = Number.parseInt(hex, 16);
    return code >= 0x20 && code < 0x7f ? String.fromCharCode(code) : `%%%${hex.toUpperCase()}`;
  });
}

function normalizePath(path: string): string {
  return normalizePercent(path);
}

/** Parse robots.txt body into groups. Malformed lines are ignored. */
export function parseRobots(text: string): RobotsGroup[] {
  const groups: RobotsGroup[] = [];
  let current: RobotsGroup | null = null;
  let pendingAgents: string[] = [];
  let sawRuleSinceAgents = false;

  const flush = (): void => {
    if (current && current.agents.length > 0) groups.push(current);
    current = null;
    pendingAgents = [];
    sawRuleSinceAgents = false;
  };

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*/, "").trim();
    if (line === "") continue;
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const field = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();

    if (field === "user-agent") {
      if (current && sawRuleSinceAgents) {
        // A new user-agent after rules started a new group.
        groups.push(current);
        current = null;
        sawRuleSinceAgents = false;
      }
      const agent = value.toLowerCase();
      if (current) current.agents.push(agent);
      else pendingAgents.push(agent);
      continue;
    }

    if (field === "allow" || field === "disallow") {
      if (!current) {
        if (pendingAgents.length === 0) continue; // rule with no group
        current = { agents: pendingAgents, allow: [], disallow: [] };
        pendingAgents = [];
      }
      if (field === "allow") current.allow.push(value);
      else current.disallow.push(value);
      sawRuleSinceAgents = true;
      continue;
    }

    if (field === "crawl-delay") {
      const n = Number(value);
      if (Number.isFinite(n) && n >= 0) {
        if (!current) {
          if (pendingAgents.length === 0) continue;
          current = { agents: pendingAgents, allow: [], disallow: [] };
          pendingAgents = [];
        }
        // stored separately by caller via extractCrawlDelay
      }
    }
    // unknown fields ignored
  }
  flush();
  return groups;
}

export function extractCrawlDelay(text: string): number | null {
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*/, "").trim();
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    if (line.slice(0, colon).trim().toLowerCase() === "crawl-delay") {
      const n = Number(line.slice(colon + 1).trim());
      if (Number.isFinite(n) && n >= 0) return n;
    }
  }
  return null;
}

/**
 * Select the most specific group(s) for a user-agent token (RFC 9309 §2.2).
 * When several groups match at the same specificity (including duplicate
 * `*` groups), their rules are MERGED: keeping only the first/last such
 * group silently dropped robots rules from the others.
 */
export function selectGroup(groups: RobotsGroup[], userAgent: string): RobotsGroup | null {
  const ua = userAgent.toLowerCase();
  let bestLen = -1;
  let specific: RobotsGroup[] = [];
  const star: RobotsGroup[] = [];
  for (const g of groups) {
    for (const agent of g.agents) {
      if (agent === "*") {
        if (!star.includes(g)) star.push(g);
        continue;
      }
      if (ua.includes(agent)) {
        if (agent.length > bestLen) {
          bestLen = agent.length;
          specific = [g];
        } else if (agent.length === bestLen && !specific.includes(g)) {
          specific.push(g);
        }
      }
    }
  }
  const chosen = specific.length > 0 ? specific : star;
  if (chosen.length === 0) return null;
  const first = chosen[0] as RobotsGroup;
  if (chosen.length === 1) return first;
  return {
    agents: chosen.flatMap((g) => g.agents),
    allow: chosen.flatMap((g) => g.allow),
    disallow: chosen.flatMap((g) => g.disallow),
  };
}

function compileRule(pattern: string): { regex: RegExp; length: number; raw: string } | null {
  if (pattern === "") return null; // empty = allow all, no rule
  let anchoredEnd = false;
  let body = pattern;
  if (body.endsWith("$")) {
    anchoredEnd = true;
    body = body.slice(0, -1);
  }
  let re = "^";
  for (const ch of body) {
    if (ch === "*") re += ".*";
    else re += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  if (anchoredEnd) re += "$";
  return { regex: new RegExp(re), length: pattern.length, raw: pattern };
}

export interface PathDecision {
  allowed: boolean;
  matchedRule: string | null;
}

/** Match a path against parsed groups for a user agent. */
export function isPathAllowed(
  groups: RobotsGroup[],
  userAgent: string,
  path: string,
): PathDecision {
  const group = selectGroup(groups, userAgent);
  if (!group) return { allowed: true, matchedRule: null };
  const normPath = normalizePath(path);
  let best: { allowed: boolean; length: number; raw: string } | null = null;
  const consider = (pattern: string, allowed: boolean): void => {
    const compiled = compileRule(pattern);
    if (!compiled) return;
    if (compiled.regex.test(normPath)) {
      if (!best || compiled.length > best.length || (compiled.length === best.length && allowed)) {
        best = { allowed, length: compiled.length, raw: compiled.raw };
      }
    }
  };
  for (const d of group.disallow) consider(d, false);
  for (const a of group.allow) consider(a, true);
  if (!best) return { allowed: true, matchedRule: null };
  const decision = best as { allowed: boolean; length: number; raw: string };
  return { allowed: decision.allowed, matchedRule: decision.raw };
}

export interface FetchRobotsOptions {
  fetchFn?: typeof fetch;
  fetchOptions?: Partial<FetchOptions>;
  config?: { robotsPolicy: string };
  userAgent?: string;
  path?: string;
  useCache?: boolean;
}

export interface RobotsGroupsResult {
  status: "ok" | "unavailable" | "unreachable";
  groups: RobotsGroup[];
  crawlDelay: number | null;
}

/**
 * Fetch (or read cached) the parsed robots groups for an origin.
 * OX cycle-5: extracted from fetchRobots so the hybrid browser tier can
 * snapshot the selected rules for in-process (Rust) policy evaluation
 * without a second robots implementation. Cache/failure semantics are
 * identical to fetchRobots (shared cache, fail-closed unreachable).
 */
export async function fetchRobotsGroups(
  origin: string,
  options: FetchRobotsOptions = {},
): Promise<RobotsGroupsResult> {
  const policy = options.config?.robotsPolicy ?? "fail_closed";
  const useCache = options.useCache ?? true;

  const cached = useCache ? cache.get(origin) : undefined;
  if (cached && cached.expiresAt > Date.now()) {
    return { status: cached.status, groups: cached.groups, crawlDelay: cached.crawlDelay };
  }
  if (cached) cache.delete(origin); // expired: drop before refetch

  const robotsUrl = new URL("/robots.txt", origin).toString();
  const initialAuthority = new URL(origin).origin;
  const opts: FetchOptions = {
    mode: "robots",
    onRedirect: (currentUrl: string, location: string) => {
      try {
        return new URL(location, currentUrl).origin === initialAuthority;
      } catch {
        return false;
      }
    },
  };
  if (options.fetchFn) opts.fetchFn = options.fetchFn;
  if (options.fetchOptions) Object.assign(opts, options.fetchOptions);
  // Robots fetch bounds (F10): see fetchRobots history — caps clamp at the
  // fetcher and caller profile can only tighten them.
  const callerLimits = options.fetchOptions?.limits ?? {};
  opts.limits = {
    ...callerLimits,
    maxCompressedBytes: Math.min(
      callerLimits.maxCompressedBytes ?? Number.POSITIVE_INFINITY,
      ROBOTS_MAX_COMPRESSED_BYTES,
    ),
    maxDecompressedBytes: Math.min(
      callerLimits.maxDecompressedBytes ?? Number.POSITIVE_INFINITY,
      ROBOTS_MAX_BYTES,
    ),
  };
  const outcome = await fetchPage(robotsUrl, opts);

  if (!outcome.ok) {
    // 5xx / network / timeout / decode → fail closed unless configured open.
    if (outcome.code === "RESOURCE_LIMIT_EXCEEDED") {
      return { status: "unreachable", groups: [], crawlDelay: null };
    }
    return policy === "fail_open_on_unreachable"
      ? { status: "unavailable", groups: [], crawlDelay: null }
      : { status: "unreachable", groups: [], crawlDelay: null };
  }

  if (outcome.status >= 400 && outcome.status < 500) {
    const entry: CacheEntry = {
      groups: [],
      status: "unavailable",
      crawlDelay: null,
      expiresAt: Date.now() + CACHE_TTL_MS,
    };
    if (useCache) setCacheEntry(origin, entry);
    return { status: "unavailable", groups: [], crawlDelay: null };
  }

  if (outcome.body.length > ROBOTS_MAX_BYTES) {
    return { status: "unreachable", groups: [], crawlDelay: null };
  }

  const groups = parseRobots(outcome.body);
  const crawlDelay = extractCrawlDelay(outcome.body);
  const entry: CacheEntry = {
    groups,
    status: "ok",
    crawlDelay,
    expiresAt: Date.now() + CACHE_TTL_MS,
  };
  if (useCache) setCacheEntry(origin, entry);
  return { status: "ok", groups, crawlDelay };
}

/** Fetch (or read cached) robots.txt for an origin and decide one path. */
export async function fetchRobots(
  origin: string,
  options: FetchRobotsOptions = {},
): Promise<RobotsResult> {
  const userAgent = options.userAgent ?? ROBOTS_USER_AGENT;
  const path = options.path ?? "/";
  const loaded = await fetchRobotsGroups(origin, options);
  if (loaded.status === "unreachable") {
    return { status: "unreachable", allowed: false, matchedRule: null, crawlDelay: null };
  }
  return decide(loaded.groups, loaded.status, loaded.crawlDelay, userAgent, path);
}

function decide(
  groups: RobotsGroup[],
  status: "ok" | "unavailable",
  crawlDelay: number | null,
  userAgent: string,
  path: string,
): RobotsResult {
  const d = isPathAllowed(groups, userAgent, path);
  return { status, allowed: d.allowed, matchedRule: d.matchedRule, crawlDelay };
}

/** Test helper: clear the in-memory cache. */
export function clearRobotsCache(): void {
  cache.clear();
}
