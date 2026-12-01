/**
 * Responsibility: Extract validated page metadata (title, description, canonical, author,
 * published_time, language, site_name) from the parsed DOM head plus JSON-LD fallbacks, and
 * carry the encoding decision (declared vs used) from the fetch stage. All values originate
 * from the page and are therefore untrusted (trust_level: "untrusted", AGENT.md §12). Bounded;
 * pure; never fetches.
 */
import type * as cheerio from "cheerio/slim";
import type { PageMetadata } from "../types";

/** Per-value cap: metadata fields are short strings; do not store megabyte meta tags. */
const MAX_FIELD_LENGTH = 1024;

export interface EncodingInfo {
  /** Charset declared by the HTTP header / BOM / meta tag, when one was detected. */
  declared: string | null;
  /** Charset actually used to decode the document. */
  used: string;
}

function bounded(value: string | undefined | null): string | undefined {
  if (value === undefined || value === null) return undefined;
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  return trimmed.slice(0, MAX_FIELD_LENGTH);
}

function metaContent($: cheerio.CheerioAPI, selector: string): string | undefined {
  return bounded($(selector).attr("content"));
}

/** Resolve a canonical link against the page URL; only http(s) targets are accepted. */
function canonicalHref($: cheerio.CheerioAPI, sourceUrl: string): string | undefined {
  const raw = $('link[rel="canonical"]').first().attr("href");
  if (raw === undefined || raw.trim() === "") return undefined;
  try {
    const resolved = new URL(raw.trim(), sourceUrl);
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return undefined;
    return bounded(resolved.href);
  } catch {
    return undefined;
  }
}

interface JsonLdFields {
  title?: string;
  author?: string;
  published_time?: string;
}

/**
 * Validate + extract from the first JSON-LD object that parses to a plain object. Validation is
 * deliberate and narrow: JSON.parse in try/catch, object shape check, string field checks.
 */
function jsonLdFields($: cheerio.CheerioAPI): JsonLdFields {
  const scripts = $('script[type="application/ld+json"]');
  for (let i = 0; i < Math.min(scripts.length, 5); i++) {
    const raw = scripts.eq(i).text();
    if (raw.length > 64 * 1024) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue; // invalid JSON-LD is metadata noise, not a page failure
    }
    if (Array.isArray(parsed)) parsed = parsed[0];
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const obj = parsed as Record<string, unknown>;
    const asString = (v: unknown): string | undefined =>
      typeof v === "string" ? bounded(v) : undefined;
    const fields: JsonLdFields = {};
    const title = asString(obj.headline) ?? asString(obj.name);
    if (title !== undefined) fields.title = title;
    const author = obj.author;
    if (typeof author === "string") {
      const a = bounded(author);
      if (a !== undefined) fields.author = a;
    } else if (author !== null && typeof author === "object") {
      const a = asString((author as Record<string, unknown>).name);
      if (a !== undefined) fields.author = a;
    }
    const published = asString(obj.datePublished);
    if (published !== undefined) fields.published_time = published;
    return fields;
  }
  return {};
}

/** Merge optional fields without violating exactOptionalPropertyTypes (no explicit undefined). */
function mergeIfMissing(
  base: Partial<PageMetadata>,
  fallback: JsonLdFields,
): Partial<PageMetadata> {
  const merged: Partial<PageMetadata> = { ...base };
  if (merged.title === undefined && fallback.title !== undefined) merged.title = fallback.title;
  if (merged.author === undefined && fallback.author !== undefined) {
    merged.author = fallback.author;
  }
  if (merged.published_time === undefined && fallback.published_time !== undefined) {
    merged.published_time = fallback.published_time;
  }
  return merged;
}

/**
 * Extract page metadata from a parsed DOM. Must be called BEFORE readability mutates the DOM
 * (§8.7.4). `encodings` carries the fetch-stage charset decision; when the fetch stage did not
 * see a declared charset, a <meta charset> in the DOM is reported as declared.
 */
export function extractMetadata(
  $: cheerio.CheerioAPI,
  sourceUrl: string,
  encodings: EncodingInfo,
): PageMetadata {
  const headTitle = bounded($("head title").first().text() ?? $("title").first().text());
  const description = metaContent($, 'meta[name="description"]');
  const ogTitle = metaContent($, 'meta[property="og:title"]');
  const authorMeta =
    bounded($('meta[name="author"]').first().attr("content")) ??
    bounded($('meta[property="article:author"]').first().attr("content"));
  const published =
    metaContent($, 'meta[property="article:published_time"]') ??
    metaContent($, 'meta[name="date"]') ??
    metaContent($, 'meta[name="datePublished"]');
  const language = bounded($("html").first().attr("lang"));
  const siteName = metaContent($, 'meta[property="og:site_name"]');
  const canonical = canonicalHref($, sourceUrl);

  const metaDeclaredCharset = bounded(
    $("meta[charset]").first().attr("charset") ??
      $('meta[http-equiv="Content-Type"]')
        .first()
        .attr("content")
        ?.match(/charset\s*=\s*"?([^";\s]+)"?/i)?.[1],
  )?.toLowerCase();

  const partial = mergeIfMissing(
    {
      ...(headTitle !== undefined
        ? { title: headTitle }
        : ogTitle !== undefined
          ? { title: ogTitle }
          : {}),
      ...(description !== undefined ? { description } : {}),
      ...(canonical !== undefined ? { canonical } : {}),
      ...(authorMeta !== undefined ? { author: authorMeta } : {}),
      ...(published !== undefined ? { published_time: published } : {}),
      ...(language !== undefined ? { language } : {}),
      ...(siteName !== undefined ? { site_name: siteName } : {}),
    },
    jsonLdFields($),
  );

  const declared = encodings.declared ?? metaDeclaredCharset ?? undefined;

  return {
    ...partial,
    trust_level: "untrusted",
    source_url: sourceUrl,
    ...(declared !== undefined ? { encoding_declared: declared } : {}),
    encoding_used: encodings.used,
  };
}
