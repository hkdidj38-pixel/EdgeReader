/**
 * Responsibility: Full REST lifecycle integration test (OPEN → SNAPSHOT → EXTRACT → ACT →
 * NEW SNAPSHOT) against the real Worker via SELF. The upstream network boundary is stubbed
 * by replacing globalThis.fetch inside the worker isolate; robots and pages are served from
 * the stub. Uses public IP-literal hosts so the SSRF DNS precheck is skipped (no DNS in
 * tests) while canonicalization/classification still runs. D1 is the real local binding.
 */
import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import m1 from "../../migrations/0001_initial.sql?raw";
import m2 from "../../migrations/0002_authorization_tokens.sql?raw";
import m3 from "../../migrations/0003_snapshot_content_html.sql?raw";
import { createApp } from "../../src/app";
import type { Env } from "../../src/config";

const AUTH = { authorization: "Bearer test-api-key" };
const ORIGIN = "https://93.184.216.34";
const DB = (env as unknown as { DB: D1Database }).DB;

function splitSql(sql: string): string[] {
  return sql
    .replace(/--[^\n]*/g, "")
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>Integration Page</title><meta name="description" content="integration"></head><body>
<nav><a href="/">Home</a></nav>
<article><h1>Integration Heading</h1>
<p>Body paragraph with enough words to be the main content of this integration test page for extraction and markdown conversion to work correctly.</p>
<a href="/next">Next page</a>
</article></body></html>`;

const NEXT = `<!doctype html><html><head><title>Next</title></head><body><article><h1>Next Heading</h1><p>Next body content here for the second snapshot.</p></article></body></html>`;

const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input : input.url);
  if (url.pathname.endsWith("/robots.txt")) {
    return new Response("User-agent: *\nAllow: /\n", {
      status: 200,
      headers: { "content-type": "text/plain" },
    });
  }
  if (url.pathname === "/page") {
    return new Response(PAGE, { status: 200, headers: { "content-type": "text/html" } });
  }
  if (url.pathname === "/next") {
    return new Response(NEXT, { status: 200, headers: { "content-type": "text/html" } });
  }
  if (url.pathname === "/formpage") {
    return new Response(
      '<!doctype html><html><head><title>Form</title></head><body><form method="post" action="/submit"><input name="q"><button>Go</button></form></body></html>',
      { status: 200, headers: { "content-type": "text/html" } },
    );
  }
  if (url.pathname === "/submit") {
    return new Response(NEXT, { status: 200, headers: { "content-type": "text/html" } });
  }
  return new Response("not found", { status: 404 });
});

beforeAll(async () => {
  await applyD1Migrations(DB, [
    { name: "0001_initial", queries: splitSql(m1) },
    { name: "0002_authorization_tokens", queries: splitSql(m2) },
    { name: "0003_snapshot_content_html", queries: splitSql(m3) },
  ]);
});
beforeEach(() => {
  mockFetch.mockClear();
  vi.stubGlobal("fetch", mockFetch);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

async function post(path: string, payload: unknown): Promise<Response> {
  return SELF.fetch(`https://edge-reader.test${path}`, {
    method: "POST",
    headers: { ...AUTH, "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
}

function open() {
  return post("/v1/open", { url: `${ORIGIN}/page` });
}

describe("REST lifecycle", () => {
  it("OPEN → SNAPSHOT → EXTRACT → ACT → NEW SNAPSHOT", async () => {
    const openRes = await open();
    expect(openRes.status).toBe(200);
    const openBody = (await openRes.json()) as {
      snapshot: {
        id: string;
        markdown: string;
        actions: Array<{ ref: string; target_url: string }>;
      };
      snapshot_token: string;
    };
    expect(openBody.snapshot.markdown).toContain("# Integration Heading");
    expect(openBody.snapshot.actions.length).toBeGreaterThan(0);

    const extractRes = await post("/v1/extract", {
      snapshot_id: openBody.snapshot.id,
      snapshot_token: openBody.snapshot_token,
      selectors: ["h1"],
    });
    expect(extractRes.status).toBe(200);
    const extractBody = (await extractRes.json()) as {
      results: Array<{ matches: Array<{ text: string }> }>;
    };
    expect(extractBody.results[0]?.matches[0]?.text).toBe("Integration Heading");

    const link =
      openBody.snapshot.actions.find((a) => a.ref && a.target_url.endsWith("/next"))?.ref ?? "";
    const actRes = await post("/v1/act", {
      snapshot_id: openBody.snapshot.id,
      snapshot_token: openBody.snapshot_token,
      action_ref: link,
    });
    expect(actRes.status).toBe(200);
    const actBody = (await actRes.json()) as { snapshot: { id: string; markdown: string } };
    expect(actBody.snapshot.id).not.toBe(openBody.snapshot.id);
    expect(actBody.snapshot.markdown).toContain("Next Heading");
  });

  it("rejects an unauthorized request", async () => {
    const res = await SELF.fetch(`https://edge-reader.test/v1/open`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: `${ORIGIN}/page` }),
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("ACCESS_DENIED");
  });

  it("rejects an invalid payload", async () => {
    const res = await post("/v1/open", { noturl: true });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("INVALID_INPUT");
  });

  it("rejects an invalid action reference", async () => {
    const openBody = (await (await open()).json()) as {
      snapshot: { id: string };
      snapshot_token: string;
    };
    const res = await post("/v1/act", {
      snapshot_id: openBody.snapshot.id,
      snapshot_token: openBody.snapshot_token,
      action_ref: "act_does_not_exist",
    });
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("INVALID_ACTION_REFERENCE");
  });

  it("rejects a tampered snapshot token", async () => {
    const openBody = (await (await open()).json()) as {
      snapshot: { id: string };
      snapshot_token: string;
    };
    const res = await post("/v1/extract", {
      snapshot_id: openBody.snapshot.id,
      snapshot_token: `${openBody.snapshot_token}x`,
      selectors: ["h1"],
    });
    expect(res.status).toBe(404);
  });

  it("advertises capabilities", async () => {
    const res = await SELF.fetch(`https://edge-reader.test/v1/capabilities`, { headers: AUTH });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { capabilities: { javascript_execution: boolean } };
    expect(body.capabilities.javascript_execution).toBe(false);
  });

  it("health is public", async () => {
    const res = await SELF.fetch(`https://edge-reader.test/health`);
    expect(res.status).toBe(200);
  });

  it("disables POST by default (AUTHORIZATION_REQUIRED) and 404s /v1/authorize", async () => {
    const openRes = await post("/v1/open", { url: `${ORIGIN}/formpage` });
    const openBody = (await openRes.json()) as {
      snapshot: { id: string; actions: Array<{ ref: string; kind: string }> };
      snapshot_token: string;
    };
    const postAction = openBody.snapshot.actions.find((a) => a.kind === "post_form");
    expect(postAction).toBeDefined();

    const actRes = await post("/v1/act", {
      snapshot_id: openBody.snapshot.id,
      snapshot_token: openBody.snapshot_token,
      action_ref: postAction?.ref,
      fields: { q: "x" },
    });
    expect(actRes.status).toBe(403);
    const actBody = (await actRes.json()) as { error: { code: string } };
    expect(actBody.error.code).toBe("AUTHORIZATION_REQUIRED");

    const authRes = await post("/v1/authorize", {
      snapshot_id: openBody.snapshot.id,
      action_ref: postAction?.ref,
      fields: {},
    });
    expect(authRes.status).toBe(404);
  });

  it("binds POST authorization to fields and rejects replay", async () => {
    const app = createApp({
      ...(env as unknown as Env),
      POST_FORMS: "authorized_only",
    });
    const appPost = (path: string, payload: unknown) =>
      app.request(`https://edge-reader.test${path}`, {
        method: "POST",
        headers: { ...AUTH, "content-type": "application/json" },
        body: JSON.stringify(payload),
      });

    const openRes = await appPost("/v1/open", { url: `${ORIGIN}/formpage` });
    const openBody = (await openRes.json()) as {
      snapshot: { id: string; actions: Array<{ ref: string; kind: string }> };
      snapshot_token: string;
    };
    const action = openBody.snapshot.actions.find((candidate) => candidate.kind === "post_form");
    expect(action).toBeDefined();

    const fields = { q: "authorized value" };
    const authorizeRes = await appPost("/v1/authorize", {
      snapshot_id: openBody.snapshot.id,
      action_ref: action?.ref,
      fields,
    });
    expect(authorizeRes.status).toBe(200);
    const authorization = (await authorizeRes.json()) as { authorization_token: string };

    const submissionCount = () =>
      mockFetch.mock.calls.filter(([input]) => {
        const requestUrl =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        return new URL(requestUrl).pathname === "/submit";
      }).length;

    const actPayload = {
      snapshot_id: openBody.snapshot.id,
      snapshot_token: openBody.snapshot_token,
      action_ref: action?.ref,
      authorization_token: authorization.authorization_token,
    };
    const mismatchedRes = await appPost("/v1/act", {
      ...actPayload,
      fields: { q: "different value" },
    });
    expect(mismatchedRes.status).toBe(403);
    expect(((await mismatchedRes.json()) as { error: { code: string } }).error.code).toBe(
      "AUTHORIZATION_INVALID",
    );
    expect(submissionCount()).toBe(0);

    const successfulRes = await appPost("/v1/act", { ...actPayload, fields });
    expect(successfulRes.status).toBe(200);
    expect(submissionCount()).toBe(1);

    const replayRes = await appPost("/v1/act", { ...actPayload, fields });
    expect(replayRes.status).toBe(403);
    expect(((await replayRes.json()) as { error: { code: string } }).error.code).toBe(
      "AUTHORIZATION_INVALID",
    );
    expect(submissionCount()).toBe(1);
  });
});
