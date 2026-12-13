/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Responsibility: Bounded CSS-selector extraction over a stored snapshot's sanitized
 * content DOM. Invalid selectors are reported per-selector rather than throwing; result
 * count and output size are bounded.
 */

import type { CheerioAPI } from "cheerio/slim";

export const MAX_SELECTORS = 20;
export const MAX_SELECTOR_LENGTH = 1000;
export const MAX_RESULTS = 100;
export const MAX_OUTPUT_BYTES = 256 * 1024;

export interface SelectorMatch {
  text: string;
  attrs: Record<string, string>;
}

export interface SelectorResult {
  selector: string;
  matches: SelectorMatch[];
  error?: string;
}

export interface ExtractResult {
  results: SelectorResult[];
  truncated: boolean;
}

export function extractSelectors(
  $: CheerioAPI,
  selectors: string[],
  maxResults = MAX_RESULTS,
): ExtractResult {
  const capped = Math.min(Math.max(1, maxResults), MAX_RESULTS);
  const results: SelectorResult[] = [];
  let truncated = false;
  let outputBytes = 0;

  for (const selector of selectors.slice(0, MAX_SELECTORS)) {
    if (outputBytes >= MAX_OUTPUT_BYTES) {
      truncated = true;
      break;
    }
    if (selector.length > MAX_SELECTOR_LENGTH) {
      results.push({ selector: selector.slice(0, 64), matches: [], error: "SELECTOR_TOO_LONG" });
      continue;
    }
    let nodes: ReturnType<CheerioAPI>;
    try {
      nodes = $(selector);
    } catch {
      results.push({ selector, matches: [], error: "INVALID_SELECTOR" });
      continue;
    }
    const matches: SelectorMatch[] = [];
    nodes.each((_i, el) => {
      if (matches.length >= capped) {
        truncated = true;
        return;
      }
      const $el = $(el);
      const attrs: Record<string, string> = {};
      const attribs = (el as unknown as { attribs?: Record<string, string> }).attribs;
      if (attribs) {
        for (const [k, v] of Object.entries(attribs)) {
          if (k === "id" || k === "class" || k === "href" || k === "src" || k === "name")
            attrs[k] = v;
        }
      }
      const text = $el.text().replace(/\s+/g, " ").trim().slice(0, 2000);
      const entry: SelectorMatch = { text, attrs };
      outputBytes += new TextEncoder().encode(JSON.stringify(entry)).byteLength;
      matches.push(entry);
    });
    results.push({ selector, matches });
  }

  return { results, truncated };
}
