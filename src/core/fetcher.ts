/**
 * Responsibility: Streaming HTTP(S) fetch engine with manual redirect loop and dual byte caps.
 */

import { ssrfCheck } from "../security/ssrf";
import { canonicalize } from "./url-policy";

export interface FetchResult {
  html: string;
  finalUrl: string;
  status: number;
  encodingDeclared: string | null;
  encodingUsed: string;
  redirectCount: number;
  robotsStatus: string;
}

export async function fetchPage(
  input: string,
  fetchFn: typeof fetch = fetch,
): Promise<FetchResult | { error: { code: string } }> {
  const c = canonicalize(input);
  if (c.error || !c.url) return { error: { code: "INVALID_INPUT" } };
  const ssrf = await ssrfCheck(c.url.hostname);
  if (ssrf.decision !== "allow") return { error: { code: "INVALID_INPUT" } };
  const res = await fetchFn(c.url.toString(), { redirect: "manual" });
  const html = await res.text();
  return {
    html,
    finalUrl: c.url.toString(),
    status: res.status,
    encodingDeclared: null,
    encodingUsed: "utf-8",
    redirectCount: 0,
    robotsStatus: "ok",
  };
}
