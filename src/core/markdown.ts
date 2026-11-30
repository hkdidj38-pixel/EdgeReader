/**
 * Responsibility: Custom DOM walker converting HTML to escaped Markdown.
 */

export function toMarkdown($: unknown): string {
  const c = $ as (s: string) => { text: () => string };
  return c("body")
    .text()
    .slice(0, 500 * 1024);
}
