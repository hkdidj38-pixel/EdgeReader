/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Responsibility: Owned, deterministic heuristic to select the main readable content
 * from a parsed DOM. No third-party readability dependency. Clones before stripping
 * by default so the caller's DOM (used for metadata/action-map) is not mutated;
 * core/document opts into in-place stripping after those passes (same outputs).
 */

import type { Cheerio, CheerioAPI } from "cheerio/slim";
import type { Element } from "domhandler";

export interface ReadabilityResult {
  content: Cheerio<Element>;
  confidence: "high" | "low";
  fallback: boolean;
}

const STRIP_SELECTORS = [
  "script",
  "style",
  "noscript",
  "template",
  "svg",
  "iframe",
  "object",
  "embed",
  "form",
  "[hidden]",
  '[aria-hidden="true"]',
  '[style*="display:none"]',
  '[style*="display: none"]',
  '[style*="visibility:hidden"]',
  '[style*="visibility: hidden"]',
].join(",");

interface DomNodeLike {
  type: string;
  name?: string;
  data?: string;
  children?: DomNodeLike[];
}

/** JS `\s` set, per UTF-16 code unit (all whitespace chars are BMP). */
function isSpaceCode(code: number): boolean {
  return (
    code === 0x20 ||
    (code >= 0x09 && code <= 0x0d) ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

/**
 * Exact equivalent of `stream.replace(/\s+/g, " ").trim().length` accumulated
 * incrementally over text-node chunks, without building the concatenated
 * string. (Profiling: $(node).text() on a 2 MB subtree allocates tens of MB
 * of transient rope/flattening garbage and inflates the V8 heap peak.)
 */
class CollapsedLength {
  len = 0;
  private pendingSpace = false;

  push(data: string): void {
    for (let i = 0; i < data.length; i++) {
      if (isSpaceCode(data.charCodeAt(i))) {
        if (this.len > 0) this.pendingSpace = true;
      } else {
        if (this.pendingSpace) {
          this.len++;
          this.pendingSpace = false;
        }
        this.len++;
      }
    }
  }
}

function streamText(node: DomNodeLike, counter: CollapsedLength): void {
  if (node.type === "text") {
    counter.push(node.data ?? "");
    return;
  }
  for (const child of node.children ?? []) streamText(child, counter);
}

function collapsedTextLength(root: DomNodeLike): number {
  const counter = new CollapsedLength();
  streamText(root, counter);
  return counter.len;
}

function firstElement(node: Cheerio<Element>): DomNodeLike | undefined {
  return node[0] as unknown as DomNodeLike | undefined;
}

function textLength(_$: CheerioAPI, node: Cheerio<Element>): number {
  const el = firstElement(node);
  return el ? collapsedTextLength(el) : 0;
}

function linkDensity(_$: CheerioAPI, node: Cheerio<Element>): number {
  const el = firstElement(node);
  if (!el) return 0;
  const text = collapsedTextLength(el) || 1;
  // Link text: anchors in document order, subtrees streamed into one counter
  // (matches find("a").map(text).join("").replace(...).trim().length).
  const anchors: DomNodeLike[] = [];
  const collect = (n: DomNodeLike): void => {
    for (const child of n.children ?? []) {
      if (child.type === "tag" && child.name === "a") anchors.push(child);
      collect(child);
    }
  };
  collect(el);
  const counter = new CollapsedLength();
  for (const anchor of anchors) streamText(anchor, counter);
  return counter.len / text;
}

function scoreCandidate($: CheerioAPI, node: Cheerio<Element>): number {
  const len = textLength($, node);
  const paragraphs = $(node).find("p").length;
  const headings = $(node).find("h1,h2,h3,h4,h5,h6").length;
  const density = linkDensity($, node);
  let score = len + paragraphs * 30 + headings * 20;
  if (density > 0.5) score *= 0.3;
  else if (density > 0.3) score *= 0.6;
  return score;
}

export interface SelectMainOptions {
  /**
   * Clone the container before stripping (default true: caller's DOM is never
   * mutated). Callers that own the DOM and have already extracted everything
   * they need (core/document after metadata + action-map) may pass false to
   * avoid a second full DOM copy; returned content and scoring are identical.
   */
  clone?: boolean;
}

export function selectMain($: CheerioAPI, options: SelectMainOptions = {}): ReadabilityResult {
  const body = $("body");
  const container = (body.length > 0 ? body : $.root()) as Cheerio<Element>;
  if (container.length === 0) {
    return { content: container, confidence: "low", fallback: true };
  }

  // Work on a clone by default so stripping does not destroy data other passes
  // already read. clone:false strips in place (see SelectMainOptions).
  const root = options.clone === false ? container : container.clone();

  // Prefer explicit semantic containers.
  const semantic = root.find("article, main, [role='main']").first();
  if (semantic.length > 0 && textLength($, semantic) >= 500) {
    strip(root);
    return { content: semantic, confidence: "high", fallback: false };
  }

  // Otherwise score div/section candidates.
  let best: Cheerio<Element> | null = null;
  let bestScore = 0;
  root.find("div, section").each((_i, el) => {
    const node = $(el);
    const s = scoreCandidate($, node);
    if (s > bestScore) {
      bestScore = s;
      best = node;
    }
  });

  strip(root);

  if (best && textLength($, best) >= 500 && bestScore >= 500) {
    return { content: best, confidence: "high", fallback: false };
  }

  // Fallback: whole body with boilerplate stripped.
  return { content: root, confidence: "low", fallback: true };
}

function strip(root: Cheerio<Element>): void {
  root.find(STRIP_SELECTORS).remove();
}
