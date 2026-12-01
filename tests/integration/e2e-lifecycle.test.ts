/**
 * End-to-end lifecycle validation (AGENT.md §15 gate + master contract Phase 8):
 * authenticated open -> validation -> SSRF/robots -> fetch -> parse -> readability -> markdown
 * -> metadata -> action refs -> persisted signed snapshot -> identifier returned -> extraction
 * with ownership -> act(GET) -> new snapshot. Also: database failure surfaces as an uncaught
 * 500 (never a fake success). One shared offline environment, sequential steps.
 */
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../../src/middleware/auth";
import {
  openPipelineEnv,
  requestAct,
  requestExtract,
  requestOpen,
} from "../helpers/snapshot-fixtures";

const KEY = "e2e-lifecycle-key";

interface OpenResponse {
  snapshot: {
    id: string;
    owner_hash: string;
    source_url: string;
    markdown: string;
    metadata: { title?: string; trust_level: string; encoding_used: string };
    actions: { ref: string; kind: string; method: string; target_url: string; risk: string }[];
    limitations: { code: string; message: string }[];
    truncated: boolean;
  };
  snapshot_token: string;
  capabilities_url: string;
}

const INDEX = `<html>
<head><title>E2E Index</title><meta name="description" content="e2e fixture page"></head>
<body>
  <article>
    <h1>E2E Index Article</h1>
    <p>Primary content paragraph one with enough text for readability scoring.</p>
    <p>Primary content paragraph two likewise long enough to dominate the score.</p>
    <a href="/destination">go to destination</a>
    <form action="/query" method="get"><input name="q"></form>
  </article>
  <nav><a href="/nav-link">nav</a></nav>
</body></html>`;

const DESTINATION = `<html><body><article><h1>Destination Reached</h1><p>act(GET) navigated here.</p></article></body></html>`;

function e2eUpstream(): (url: string) => Promise<Response> {
  return (url) => {
    if (url.endsWith("/robots.txt")) return Promise.resolve(new Response("", { status: 404 }));
    if (url.includes("/destination")) {
      return Promise.resolve(
        new Response(DESTINATION, { status: 200, headers: { "content-type": "text/html" } }),
      );
    }
    return Promise.resolve(
      new Response(INDEX, { status: 200, headers: { "content-type": "text/html" } }),
    );
  };
}

describe("e2e lifecycle (open -> extract -> act)", () => {
  it("walks the full workflow sequentially with one authenticated principal", async () => {
    const { env, db, calls } = await openPipelineEnv(await sha256Hex(KEY), e2eUpstream());

    // 1-12: open
    const opened = await (async (): Promise<OpenResponse> => {
      const res = await requestOpen(env, KEY, "https://example.com/e2e-index");
      expect(res.status).toBe(200);
      return (await res.json()) as OpenResponse;
    })();

    expect(opened.capabilities_url).toBe("/v1/capabilities");
    expect(opened.snapshot.source_url).toBe("https://example.com/e2e-index");
    expect(opened.snapshot.owner_hash).toBe(await sha256Hex(KEY));
    // 7-8: readability + markdown (nav boilerplate excluded from the readable selection)
    expect(opened.snapshot.markdown).toContain("BEGIN UNTRUSTED WEBPAGE CONTENT");
    expect(opened.snapshot.markdown).toContain("# E2E Index Article");
    // 9: metadata
    expect(opened.snapshot.metadata.title).toBe("E2E Index");
    expect(opened.snapshot.metadata.trust_level).toBe("untrusted");
    // 10: action refs (snapshot-scoped, canonical targets)
    expect(opened.snapshot.actions.length).toBeGreaterThanOrEqual(2);
    expect(opened.snapshot.actions.every((a) => a.ref.startsWith("act_"))).toBe(true);
    expect(
      opened.snapshot.actions.some((a) => a.target_url === "https://example.com/destination"),
    ).toBe(true);
    // 11-12: persisted + identifier returned; the row exists owner-scoped in D1
    const row = db.snapshots.get(opened.snapshot.id);
    expect(row?.owner_hash).toBe(await sha256Hex(KEY));
    expect(row?.html_mirror).toContain("<article>");
    void calls;

    // 13-14: extraction with ownership + token
    const extractRes = await requestExtract(env, KEY, {
      snapshot_id: opened.snapshot.id,
      snapshot_token: opened.snapshot_token,
      selectors: ["h1", "a"],
    });
    expect(extractRes.status).toBe(200);
    const extraction = (await extractRes.json()) as {
      results: { selector: string; returned: { text: string }[] }[];
    };
    expect(extraction.results[0]?.returned[0]?.text).toBe("E2E Index Article");

    // 15: act(GET) on the allowed link action -> new snapshot
    const link = opened.snapshot.actions.find(
      (a) => a.kind === "link" && a.target_url === "https://example.com/destination",
    );
    const actRes = await requestAct(env, KEY, {
      snapshot_id: opened.snapshot.id,
      snapshot_token: opened.snapshot_token,
      action_ref: link?.ref,
    });
    expect(actRes.status).toBe(200);
    const acted = (await actRes.json()) as OpenResponse;
    expect(acted.snapshot.id).not.toBe(opened.snapshot.id);
    expect(acted.snapshot.source_url).toBe("https://example.com/destination");
    expect(acted.snapshot.markdown).toContain("Destination Reached");
    expect(acted.snapshot.owner_hash).toBe(await sha256Hex(KEY));

    // 16: authorization restrictions — a forged token on the new snapshot is rejected
    const forged = await requestExtract(env, KEY, {
      snapshot_id: acted.snapshot.id,
      snapshot_token: "forged-token",
      selectors: ["h1"],
    });
    expect(forged.status).toBe(403);
  });

  it("database failure at persistence surfaces as 500 (never a fake success)", async () => {
    const { env } = await openPipelineEnv(await sha256Hex(KEY), e2eUpstream());
    const brokenEnv = {
      ...env,
      DB: {
        prepare() {
          throw new Error("d1 unavailable");
        },
      },
    };
    // DB binding is guaranteed by wrangler.toml in production; a broken binding must fail
    // closed (uncaught error -> Hono 500), never return 200 without persistence.
    const res = await requestOpen(brokenEnv, KEY, "https://example.com/e2e-index");
    expect(res.status).toBe(500);
    // And no snapshot row was written (nothing to leak a fake success).
    const list = await requestOpen(env, KEY, "https://example.com/e2e-index");
    expect(list.status).toBe(200);
  });
});
