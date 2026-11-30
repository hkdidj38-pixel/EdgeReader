/**
 * Responsibility: Owned heuristic to select main readable content from a parsed DOM.
 */
import type * as cheerio from "cheerio/slim";

export function selectMain($: cheerio.CheerioAPI): cheerio.Cheerio<unknown> {
  // placeholder: return body
  return $("body");
}
