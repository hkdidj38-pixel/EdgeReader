/**
 * Responsibility: CSS selector extraction from a stored snapshot's bounded HTML mirror
 * (AGENT.md §5 file contract: "CSS selector extraction from snapshot structures"). The mirror
 * is the page HTML captured at open time (capped at 512 KB, possibly truncated); selectors run
 * against a fresh bounded parse of that mirror — the open pipeline's single-parse rule applies
 * to the open pipeline, not to a later extraction request. Results are bounded and the raw
 * HTML is never returned, only extracted text and a safe attribute allowlist.
 */
import * as cheerio from "cheerio/slim";
import type { AnyNode } from "domhandler";

const MAX_ELEMENT_COUNT = 20000;
const MAX_MATCHES_PER_SELECTOR = 500;
const MAX_TEXT_PER_MATCH = 500;
const MAX_SELECTORS = 20;
const MAX_RESULTS = 100;

/** Attributes safe to return. Never returns arbitrary attribute values (e.g. on* handlers). */
const SAFE_ATTRIBUTES = new Set([
  "href",
  "src",
  "alt",
  "title",
  "id",
  "class",
  "name",
  "type",
  "value",
  "content",
  "rel",
  "datetime",
  "lang",
  "placeholder",
  "action",
  "method",
]);

export interface SelectorMatch {
  tag: string;
  text: string;
  attributes: Record<string, string>;
}

export interface SelectorResultSet {
  selector: string;
  total_matches: number;
  returned: SelectorMatch[];
}

export interface ExtractOk {
  results: SelectorResultSet[];
  /** Opaque offset token: present when more matches exist beyond max_results. */
  next_cursor: string | null;
  truncated: boolean;
}

export interface ExtractError {
  error: { code: string; message: string };
}

export type ExtractResult = ExtractOk | ExtractError;

export interface ExtractOptions {
  /** 1..100 (§8.3 per-request cap); validated by the schema before reaching this module. */
  maxResults?: number;
  /** Opaque continuation token emitted by a previous response's next_cursor. */
  cursor?: string;
}

function safeAttributes(attribs: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (attribs === undefined) return out;
  for (const [name, value] of Object.entries(attribs)) {
    if (SAFE_ATTRIBUTES.has(name) && value !== "") {
      // URL-bearing attributes with executing schemes are omitted entirely (defense in depth:
      // extraction output is data, but it must not advertise clickable javascript:/data: URIs).
      if (
        (name === "href" || name === "src" || name === "action") &&
        /^(javascript|data|vbscript):/i.test(value.trim())
      ) {
        continue;
      }
      out[name] = value.slice(0, MAX_TEXT_PER_MATCH);
    }
  }
  return out;
}

function matchOf($: cheerio.CheerioAPI, el: AnyNode): SelectorMatch {
  const node$ = $(el);
  const tag = ((el as { name?: string })?.name ?? "").toLowerCase();
  const text = node$.text().replace(/\s+/g, " ").trim().slice(0, MAX_TEXT_PER_MATCH);
  return {
    tag,
    text,
    attributes: safeAttributes((el as { attribs?: Record<string, string> }).attribs),
  };
}

function parseCursor(cursor: string | undefined): number | null {
  if (cursor === undefined || cursor === "") return 0;
  const n = Number(cursor);
  if (!Number.isInteger(n) || n < 0) return null;
  return n;
}

/**
 * Run selectors against a bounded HTML mirror. Malformed/truncated mirrors degrade gracefully
 * (htmlparser2 auto-closes); a selector that fails to compile or matches nothing yields an
 * empty result set rather than an error, so one bad selector cannot destroy the whole request.
 */
export function extractSelectors(
  html: string,
  selectors: string[],
  options: ExtractOptions = {},
): ExtractResult {
  if (selectors.length === 0 || selectors.length > MAX_SELECTORS) {
    return { error: { code: "INVALID_INPUT", message: "selectors must contain 1..20 entries." } };
  }
  const offset = parseCursor(options.cursor);
  if (offset === null) {
    return { error: { code: "INVALID_INPUT", message: "cursor must be a non-negative integer." } };
  }
  const maxResults = Math.min(Math.max(options.maxResults ?? MAX_RESULTS, 1), MAX_RESULTS);

  const $ = cheerio.load(html);
  const elementCount = $("*").length;
  if (elementCount > MAX_ELEMENT_COUNT) {
    return {
      error: { code: "RESOURCE_LIMIT_EXCEEDED", message: "Snapshot mirror exceeds parser limits." },
    };
  }

  // Gather matches across selectors in selector order, then apply the global pagination window.
  const perSelector: SelectorResultSet[] = [];
  let total = 0;
  for (const selector of selectors.slice(0, MAX_SELECTORS)) {
    const resultSet: SelectorMatch[] = [];
    let totalMatches = 0;
    try {
      const matched = $(selector);
      totalMatches = Math.min(matched.length, MAX_MATCHES_PER_SELECTOR);
      for (let i = 0; i < totalMatches; i++) {
        const el = matched.get(i);
        if (el === undefined) continue;
        resultSet.push(matchOf($, el));
      }
    } catch {
      // Invalid selector syntax: report as an empty set; the structured error path stays 200.
      totalMatches = 0;
    }
    total += resultSet.length;
    perSelector.push({
      selector,
      total_matches: totalMatches,
      returned: resultSet,
    });
  }

  if (offset >= total) {
    return { results: perSelector, next_cursor: null, truncated: offset > 0 };
  }

  // Apply the global window [offset, offset + maxResults) across the flattened match list.
  const windowEnd = offset + maxResults;
  let running = 0;
  let truncated = false;
  const results: SelectorResultSet[] = [];
  for (const set of perSelector) {
    const start = Math.max(offset - running, 0);
    const end = Math.max(windowEnd - running, 0);
    const matches = set.returned;
    if (start < matches.length) {
      const slice = matches.slice(start, Math.min(end, matches.length));
      results.push({ ...set, returned: slice, total_matches: set.total_matches });
    } else {
      results.push({ ...set, returned: [], total_matches: set.total_matches });
    }
    running += matches.length;
  }
  truncated = total > windowEnd;

  return {
    results,
    next_cursor: truncated ? String(windowEnd) : null,
    truncated,
  };
}
