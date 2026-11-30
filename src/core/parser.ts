/**
 * Responsibility: Single cheerio/slim parse producing a shared DOM and derived outputs.
 */
import * as cheerio from "cheerio/slim";

export interface ParsedDom {
  root: cheerio.CheerioAPI;
  elementCount: number;
}

export function parseHtml(html: string): ParsedDom | { error: { code: string } } {
  const $ = cheerio.load(html);
  const count = $("*").length;
  if (count > 20000) return { error: { code: "RESOURCE_LIMIT_EXCEEDED" } };
  return { root: $, elementCount: count };
}
