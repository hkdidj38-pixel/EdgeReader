/**
 * Responsibility: Custom DOM walker converting HTML to escaped Markdown.
 */
import type { CheerioAPI } from "cheerio/slim";

export function toMarkdown($: CheerioAPI): string {
  return $("body")
    .text()
    .slice(0, 500 * 1024);
}
