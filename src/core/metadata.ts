/**
 * Responsibility: Extract page metadata from a parsed DOM.
 */

export function extractMetadata(
  $: unknown,
  sourceUrl: string,
): { title?: string; trust_level: "untrusted"; source_url: string; encoding_used: string } {
  return {
    title: ($ as (s: string) => { first: () => { text: () => string } })("title").first().text(),
    trust_level: "untrusted",
    source_url: sourceUrl,
    encoding_used: "utf-8",
  };
}
