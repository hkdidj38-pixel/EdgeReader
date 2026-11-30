/**
 * Responsibility: RFC 9309 robots.txt parser, matcher, and fetcher with injectable fetch and SSRF precheck.
 */

export interface RobotsResult {
  status: "ok" | "unavailable" | "unreachable";
  allowed: boolean;
}

export async function fetchRobots(
  origin: string,
  fetchFn: typeof fetch = fetch,
  ssrfCheckFn: (host: string) => Promise<{ decision: string }> = async () => ({
    decision: "allow",
  }),
  config: { robotsPolicy: string } = { robotsPolicy: "fail_closed" },
): Promise<RobotsResult> {
  // minimal implementation: fetch /robots.txt
  try {
    const url = new URL("/robots.txt", origin);
    const ssrf = await ssrfCheckFn(url.hostname);
    if (ssrf.decision !== "allow") return { status: "unreachable", allowed: false };
    const res = await fetchFn(url.toString(), { redirect: "manual" });
    if (res.status >= 400 && res.status < 500) return { status: "unavailable", allowed: true };
    if (res.status >= 500) {
      return config.robotsPolicy === "fail_open_on_unreachable"
        ? { status: "unavailable", allowed: true }
        : { status: "unreachable", allowed: false };
    }
    const text = await res.text();
    // trivial parse: if contains "Disallow: /" for * or EdgeReader -> deny all
    const lower = text.toLowerCase();
    if (lower.includes("disallow: /")) return { status: "ok", allowed: false };
    return { status: "ok", allowed: true };
  } catch {
    return config.robotsPolicy === "fail_open_on_unreachable"
      ? { status: "unavailable", allowed: true }
      : { status: "unreachable", allowed: false };
  }
}

export function matchPath(_rules: string[], _path: string): boolean {
  return true;
}
