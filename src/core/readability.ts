/**
 * Responsibility: Owned, deterministic heuristic to select the main readable content
 * from a parsed DOM. No third-party readability dependency. Operates on a clone so the
 * caller's DOM (used for metadata/action-map) is not mutated.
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

function textLength($: CheerioAPI, node: Cheerio<Element>): number {
  return $(node).text().replace(/\s+/g, " ").trim().length;
}

function linkDensity($: CheerioAPI, node: Cheerio<Element>): number {
  const text = $(node).text().replace(/\s+/g, " ").trim().length || 1;
  const linkText = $(node)
    .find("a")
    .map((_i, el) => $(el).text())
    .get()
    .join("")
    .replace(/\s+/g, " ")
    .trim().length;
  return linkText / text;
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

export function selectMain($: CheerioAPI): ReadabilityResult {
  const body = $("body");
  const container = (body.length > 0 ? body : $.root()) as Cheerio<Element>;
  if (container.length === 0) {
    return { content: container, confidence: "low", fallback: true };
  }

  // Work on a clone so stripping does not destroy data other passes already read.
  const root = container.clone();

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
