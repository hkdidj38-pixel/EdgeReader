/**
 * Responsibility: Wrap untrusted page content in explicit boundary markers.
 */

export function wrapUntrusted(content: string, sourceUrl: string, fetchedAt: string): string {
  return `--- BEGIN UNTRUSTED WEBPAGE CONTENT ---\nSource: ${sourceUrl}\nFetched: ${fetchedAt}\nTrust: UNTRUSTED\n${content}\n--- END UNTRUSTED WEBPAGE CONTENT ---`;
}
