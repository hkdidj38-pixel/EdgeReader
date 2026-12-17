/**
 * Responsibility: REST-level tests for the hybrid read-fallback hook in
 * openUrl (src/core/pipeline.ts) and the accurate capability reporting:
 * the browser fallback runs ONLY after a successful LOW_CONFIDENCE static
 * extraction, never after a security/robots denial, a null/throwing
 * fallback keeps the static result unchanged, and /v1/capabilities +
 * MCP description advertise exactly what the deployment provides.
 * Fully offline: the fallback is an injected test function (no bridge).
 */
import { describe, expect, it } from "vitest";
import { createApp } from "../../src/app";
import type { BrowserFallback, Env } from "../../src/config";
import type { DocumentOutputs } from "../../src/core/document";
import type { TransportFn } from "../../src/core/fetcher";
import { env as harnessEnv } from "../helpers/node-harness";

const AUTH = { authorization: "Bearer test-api-key" };
const ORIGIN = "https://93.184.216.34";

const LOW_PAGE = "<html><body><p>tiny</p></body></html>";
const HIGH_PAGE =
  "<html><body><main><article>" +
  "<p>High confidence paragraph with plenty of meaningful article text for scoring readiness now.</p>".repeat(
    8,
  ) +
  "</article></main></body></html>";

function transport(
  pages: Map<string, { status: number; body?: string }>,
  robots = "User-agent: *\nAllow: /\n",
): TransportFn {
  return async (url) => {
    if (new URL(url).pathname.endsWith("/robots.txt")) {
      const res = new Response(robots, { headers: { "content-type": "text/plain" } });
      let c = false;
      return {
        status: res.status,
        headers: res.headers,
        body: res.body,
        async cancel() {
          if (c) return;
          c = true;
          try {
            await res.body?.cancel();
          } catch {
            /* already closed */
          }
        },
      };
    }
    const entry = pages.get(url);
    if (!entry) throw new Error(`unscripted ${url}`);
    const res = new Response(entry.body ?? "", {
      status: entry.status,
      headers: { "content-type": "text/html" },
    });
    let c = false;
    return {
      status: res.status,
      headers: res.headers,
      body: res.body,
      async cancel() {
        if (c) return;
        c = true;
        try {
          await res.body?.cancel();
        } catch {
          /* already closed */
        }
      },
    };
  };
}

function envWithPage(page: { status: number; body?: string }, extra: Partial<Env> = {}): Env {
  return {
    ...harnessEnv,
    transportFn: transport(new Map([[`${ORIGIN}/page`, page]])),
    ...extra,
  };
}

/** A fallback that "improves" any low-confidence page deterministically. */
function improvingFallback(calls: string[]): BrowserFallback {
  return async ({ url, staticOutputs }) => {
    calls.push(url);
    const outputs: DocumentOutputs = {
      ...staticOutputs,
      markdown: "# Improved by browser fallback",
      limitations: staticOutputs.limitations.filter((l) => l.code !== "LOW_CONFIDENCE"),
      contentHtml: "<main>improved</main>",
    };
    return { outputs, finalUrl: url };
  };
}

async function open(env: Env, path = "/page"): Promise<Response> {
  return createApp(env).fetch(
    new Request("https://edge-reader.test/v1/open", {
      method: "POST",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({ url: `${ORIGIN}${path}` }),
    }),
  );
}

interface OpenBody {
  snapshot: { markdown: string; limitations: Array<{ code: string }> };
}

describe("hybrid read fallback (REST)", () => {
  it("enforces the overall deadline even if a fallback does not settle", async () => {
    const env = envWithPage(
      { status: 200, body: LOW_PAGE },
      {
        fetchLimits: { totalTimeoutMs: 80 },
        browserFallback: async () => await new Promise(() => {}),
      },
    );
    const res = await open(env);
    expect(res.status).toBe(504);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("TIMEOUT");
  });

  it("keeps the static result untouched when no fallback is configured", async () => {
    const env = envWithPage({ status: 200, body: LOW_PAGE });
    const res = await open(env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as OpenBody;
    expect(body.snapshot.limitations.some((l) => l.code === "LOW_CONFIDENCE")).toBe(true);
    expect(body.snapshot.markdown).toContain("tiny");
  });

  it("uses the improved fallback result after LOW_CONFIDENCE", async () => {
    const calls: string[] = [];
    const env = envWithPage(
      { status: 200, body: LOW_PAGE },
      { browserFallback: improvingFallback(calls), hybridIsolation: "cgroup_v2" },
    );
    const res = await open(env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as OpenBody;
    expect(body.snapshot.markdown).toBe("# Improved by browser fallback");
    expect(body.snapshot.limitations.some((l) => l.code === "LOW_CONFIDENCE")).toBe(false);
    expect(calls).toEqual([`${ORIGIN}/page`]);
  });

  it("a null fallback keeps the static result unchanged", async () => {
    const calls: string[] = [];
    const env = envWithPage(
      { status: 200, body: LOW_PAGE },
      {
        browserFallback: async (input) => {
          calls.push(input.url);
          return null;
        },
      },
    );
    const res = await open(env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as OpenBody;
    expect(body.snapshot.limitations.some((l) => l.code === "LOW_CONFIDENCE")).toBe(true);
    expect(body.snapshot.markdown).toContain("tiny");
    expect(calls).toHaveLength(1);
  });

  it("a throwing fallback keeps the static result unchanged (best-effort)", async () => {
    const env = envWithPage(
      { status: 200, body: LOW_PAGE },
      {
        browserFallback: async () => {
          throw new Error("bridge exploded");
        },
      },
    );
    const res = await open(env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as OpenBody;
    expect(body.snapshot.limitations.some((l) => l.code === "LOW_CONFIDENCE")).toBe(true);
  });

  it("never calls the fallback without LOW_CONFIDENCE", async () => {
    const calls: string[] = [];
    const env = envWithPage(
      { status: 200, body: HIGH_PAGE },
      { browserFallback: improvingFallback(calls) },
    );
    const res = await open(env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as OpenBody;
    expect(body.snapshot.limitations.some((l) => l.code === "LOW_CONFIDENCE")).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("never calls the fallback after a robots/security denial", async () => {
    const calls: string[] = [];
    const env = envWithPage(
      { status: 200, body: LOW_PAGE },
      { browserFallback: improvingFallback(calls) },
    );
    // Swap in a transport that denies everything at the shared boundary.
    const denying: Env = {
      ...env,
      transportFn: async (url) => {
        if (new URL(url).pathname.endsWith("/robots.txt")) {
          const res = new Response("User-agent: *\nDisallow: /\n", {
            headers: { "content-type": "text/plain" },
          });
          let c = false;
          return {
            status: res.status,
            headers: res.headers,
            body: res.body,
            async cancel() {
              if (c) return;
              c = true;
              try {
                await res.body?.cancel();
              } catch {
                /* already closed */
              }
            },
          };
        }
        throw new Error("should not fetch the page");
      },
    };
    const res = await open(denying);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(calls).toHaveLength(0);
  });
});

describe("capabilities + MCP description accuracy", () => {
  async function capabilities(env: Env): Promise<Record<string, unknown>> {
    const res = await createApp(env).fetch(
      new Request("https://edge-reader.test/v1/capabilities", { headers: AUTH }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      capabilities: Record<string, unknown>;
      hybrid: Record<string, unknown>;
    };
    return { ...body.capabilities, hybrid: body.hybrid };
  }

  it("static deployment: no browser capability, hybrid.available false", async () => {
    const env = envWithPage({ status: 200, body: LOW_PAGE });
    const caps = await capabilities(env);
    expect(caps.javascript_execution).toBe(false);
    expect(caps.browser_rendering).toBe(false);
    expect(caps.screenshots).toBe(false);
    expect(caps.hybrid).toEqual({
      configured: false,
      available: false,
      unrestricted_destinations: false,
      fallback_trigger: null,
      isolation: null,
    });
  });

  it("reports a configured fallback as unavailable after containment failure", async () => {
    const caps = await capabilities(
      envWithPage(
        { status: 200, body: LOW_PAGE },
        {
          browserFallback: improvingFallback([]),
          hybridIsolation: "cgroup_v2",
          hybridReady: () => false,
        },
      ),
    );
    expect(caps.browser_rendering).toBe(false);
    expect(caps.hybrid).toMatchObject({
      configured: true,
      available: false,
      fallback_trigger: null,
      unrestricted_destinations: false,
    });
  });

  it("hybrid deployment: exact fallback trigger + isolation reported", async () => {
    const env = envWithPage(
      { status: 200, body: LOW_PAGE },
      { browserFallback: improvingFallback([]), hybridIsolation: "cgroup_v2" },
    );
    const caps = await capabilities(env);
    expect(caps.javascript_execution).toBe("low_confidence_fallback");
    expect(caps.browser_rendering).toBe("low_confidence_fallback");
    expect(caps.screenshots).toBe(false);
    expect(caps.hybrid).toEqual({
      configured: true,
      available: true,
      unrestricted_destinations: false,
      fallback_trigger: "low_confidence_static",
      isolation: "cgroup_v2",
    });
  });
});
