/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Responsibility: Extract and validate page metadata from a parsed DOM (title, meta,
 * Open Graph, canonical, author, publication time, language, declared encoding).
 * JSON-LD is treated as untrusted structured data and parsed defensively; scripts are
 * never executed.
 */

import type { CheerioAPI } from "cheerio/slim";
import type { PageMetadata } from "../types/index";

function metaContent($: CheerioAPI, selector: string): string | undefined {
  const v = $(selector).first().attr("content");
  if (v === undefined) return undefined;
  const t = v.trim();
  return t === "" ? undefined : t;
}

function validHttpUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
    if (u.username || u.password) return undefined;
    return u.toString();
  } catch {
    return undefined;
  }
}

/** Extract a headline/date/author from a JSON-LD blob without trusting it. */
function jsonLdHints($: CheerioAPI): { title?: string; author?: string; published?: string } {
  const hints: { title?: string; author?: string; published?: string } = {};
  $('script[type="application/ld+json"]').each((_i, el) => {
    let data: unknown;
    try {
      data = JSON.parse($(el).text());
    } catch {
      return;
    }
    const visit = (node: unknown): void => {
      if (!node || typeof node !== "object") return;
      const obj = node as Record<string, unknown>;
      if (typeof obj.headline === "string" && !hints.title) hints.title = obj.headline;
      if (typeof obj.datePublished === "string" && !hints.published)
        hints.published = obj.datePublished;
      const author = obj.author;
      if (typeof author === "string" && !hints.author) hints.author = author;
      else if (author && typeof author === "object") {
        const name = (author as Record<string, unknown>).name;
        if (typeof name === "string" && !hints.author) hints.author = name;
      }
      for (const value of Object.values(obj)) {
        if (Array.isArray(value)) value.forEach(visit);
        else if (value && typeof value === "object") visit(value);
      }
    };
    if (Array.isArray(data)) data.forEach(visit);
    else visit(data);
  });
  return hints;
}

export function extractMetadata(
  $: CheerioAPI,
  sourceUrl: string,
  encodingDeclared: string | null = null,
): PageMetadata {
  const declaredCharset =
    encodingDeclared ??
    $("meta[charset]").first().attr("charset") ??
    metaContent($, 'meta[http-equiv="Content-Type" i]')?.match(/charset=([^;\s]+)/i)?.[1] ??
    null;

  const ld = jsonLdHints($);

  const title =
    metaContent($, 'meta[property="og:title"]') ??
    ($("title").first().text().trim() || ld.title || undefined);

  const description =
    metaContent($, 'meta[property="og:description"]') ??
    metaContent($, 'meta[name="description"]') ??
    undefined;

  const canonical = validHttpUrl($('link[rel="canonical"]').first().attr("href") ?? undefined);

  const author =
    metaContent($, 'meta[name="author"]') ??
    metaContent($, 'meta[property="article:author"]') ??
    ld.author ??
    undefined;

  const published =
    metaContent($, 'meta[property="article:published_time"]') ??
    metaContent($, 'meta[name="date"]') ??
    ld.published ??
    undefined;

  const language =
    $("html").first().attr("lang") ??
    metaContent($, 'meta[http-equiv="content-language"]') ??
    undefined;

  const siteName = metaContent($, 'meta[property="og:site_name"]') ?? undefined;

  const metadata: PageMetadata = {
    trust_level: "untrusted",
    source_url: sourceUrl,
    encoding_used: "utf-8",
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(canonical ? { canonical } : {}),
    ...(author ? { author } : {}),
    ...(published ? { published_time: published } : {}),
    ...(language ? { language } : {}),
    ...(siteName ? { site_name: siteName } : {}),
    ...(declaredCharset ? { encoding_declared: declaredCharset } : {}),
  };
  return metadata;
}
