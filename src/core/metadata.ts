/**
 * Responsibility: Extract page metadata from a parsed DOM.
 */
import type { CheerioAPI } from "cheerio/slim";

export function extractMetadata(
  $: CheerioAPI,
  sourceUrl: string,
): { title?: string; trust_level: "untrusted"; source_url: string; encoding_used: string } {
  const title = $("title").first().text() || undefined;
  const desc = $('meta[name="description"]').attr("content");
  return {
    title,
    trust_level: "untrusted",
    source_url: sourceUrl,
    encoding_used: "utf-8",
    ...(desc ? { description: desc } : {}),
  } as { title?: string; trust_level: "untrusted"; source_url: string; encoding_used: string };
}
