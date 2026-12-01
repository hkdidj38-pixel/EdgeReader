/**
 * Responsibility: Owned deterministic main-content heuristic (AGENT.md §8.7). Strips non-content
 * elements and hidden nodes, scores candidates (article/main/[role=main], then div/section) by
 * text length, paragraph count, heading count, and link density, and returns the best candidate
 * subtree for Markdown conversion. No dependency beyond cheerio; never re-parses; no IO.
 */
import type * as cheerio from "cheerio/slim";
import type { AnyNode } from "domhandler";

/** Maximum accepted text length before the readability stage reports a resource limit. */
const MAX_TEXT_LENGTH = 2 * 1024 * 1024;

const NOISE_SELECTOR =
  "script, style, noscript, template, iframe, object, embed, form, svg, link, meta, button, input, select, textarea";

const BOILERPLATE_SELECTOR =
  "nav, aside, footer, header, [role='navigation'], [role='banner'], [role='contentinfo'], [role='complementary'], [aria-hidden='true']";

const PREFERRED_SELECTOR = "article, main, [role='main']";
const CANDIDATE_SELECTOR = "div, section";

export interface ReadabilityError {
  error: { code: string; message: string };
}

export interface ReadabilitySelection {
  scope: cheerio.Cheerio<AnyNode>;
  strategy: "preferred" | "scored" | "body";
}

export type ReadabilityResult = ReadabilitySelection | ReadabilityError;

/** Inline/attribute signals that mark a node as hidden (§8.7.1). */
function isHiddenNode(el: AnyNode): boolean {
  const attribs = (el as { attribs?: Record<string, string> }).attribs;
  if (attribs === undefined) return false;
  if (attribs["hidden"] !== undefined) return true;
  if (attribs["aria-hidden"] === "true") return true;
  const style = (attribs["style"] ?? "").replace(/\s+/g, "").toLowerCase();
  return style.includes("display:none") || style.includes("visibility:hidden");
}

/** Remove noise and hidden nodes inside `scope`. Mutates the shared DOM. */
function stripNoiseAndHidden(scope: cheerio.Cheerio<AnyNode>): void {
  scope.find(NOISE_SELECTOR).remove();
  scope.find(BOILERPLATE_SELECTOR).remove();
  scope.find("*").each((_i, el) => {
    if (isHiddenNode(el)) {
      // cheerio .each iterates a snapshot array, so removal during traversal is safe.
      scope.find(el).remove();
    }
  });
}

interface CandidateScore {
  el: AnyNode;
  score: number;
  textLength: number;
}

/** Deterministic scoring: text length minus link density, plus paragraph/heading bonuses. */
function scoreCandidate(el: AnyNode, $: cheerio.CheerioAPI): CandidateScore {
  const node$ = $(el);
  const text = node$.text().replace(/\s+/g, " ").trim();
  const textLength = text.length;
  const linkTextLength = node$.find("a").text().replace(/\s+/g, " ").trim().length;
  const linkDensity = textLength === 0 ? 1 : linkTextLength / textLength;
  const paragraphCount = node$.find("p").length;
  const headingCount = node$.find("h1, h2, h3, h4, h5, h6").length;
  const score =
    Math.round(textLength * (1 - linkDensity)) + paragraphCount * 100 + headingCount * 50;
  return { el, score, textLength };
}

/**
 * Select the main readable content from an already-parsed document. Operates destructively on
 * the shared DOM: callers must derive metadata and the action map BEFORE calling this (§8.7.4).
 */
export function selectMain($: cheerio.CheerioAPI): ReadabilityResult {
  // htmlparser2 (cheerio/slim) does not synthesize <body> for fragment documents; walk the
  // document root in that case so fragment and empty pages still degrade gracefully.
  const scope: cheerio.Cheerio<AnyNode> =
    $("body").length > 0
      ? ($("body") as cheerio.Cheerio<AnyNode>)
      : ($.root() as cheerio.Cheerio<AnyNode>);

  stripNoiseAndHidden(scope);

  const totalTextLength = scope.text().replace(/\s+/g, " ").trim().length;
  if (totalTextLength > MAX_TEXT_LENGTH) {
    return {
      error: { code: "RESOURCE_LIMIT_EXCEEDED", message: "Page text exceeds readability cap." },
    };
  }

  // §8.7.3: prefer article/main/[role=main] when it carries >= 500 chars of text.
  const preferred = $(PREFERRED_SELECTOR).first();
  if (preferred.length > 0) {
    const preferredText = preferred.text().replace(/\s+/g, " ").trim();
    if (preferredText.length >= 500) {
      return { scope: preferred, strategy: "preferred" };
    }
  }

  // Otherwise score div/section candidates deterministically and take the best.
  let best: CandidateScore | null = null;
  $(CANDIDATE_SELECTOR).each((_i, el) => {
    const scored = scoreCandidate(el, $);
    if (scored.textLength < 100) return; // containers of only links/padding are not content
    if (best === null || scored.score > best.score) best = scored;
  });

  if (best !== null && (best as CandidateScore).score > 0) {
    const bestScored = best as CandidateScore;
    return { scope: $(bestScored.el), strategy: "scored" };
  }

  // §8.7.3 fallback: body (or root) with boilerplate already stripped above.
  return { scope, strategy: "body" };
}
