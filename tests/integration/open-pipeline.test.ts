/**
 * Integration tests for the open pipeline end-to-end through the real Hono app:
 * auth -> validate -> canonicalize -> SSRF precheck -> fetch (mock) -> parse -> action map ->
 * signed snapshot -> storage round-trip. All offline (mock fetchFn + fake D1).
 */
import { describe, expect, it } from "vitest";
import { app } from "../../src/app";
import { sha256Hex } from "../../src/middleware/auth";
import { getSnapshotByIdForOwner, signSnapshotToken } from "../../src/storage/snapshots";
import type { ActionRef, Snapshot } from "../../src/types";
import postFormHtml from "../fixtures/post-form.html?raw";
import {
  allowRobotsUpstream,
  expectOpenErrorCode,
  openPipelineEnv,
  requestOpen,
  upstreamOf,
} from "../helpers/snapshot-fixtures";

const KEY = "integration-test-key";

interface OpenResponse {
  snapshot: Snapshot;
  snapshot_token: string;
  capabilities_url: string;
}

const pageFixture = (): Response =>
  new Response(postFormHtml, { status: 200, headers: { "content-type": "text/html" } });

async function openPostForm(): Promise<{ res: Response; body: OpenResponse; calls: string[] }> {
  const { env, calls } = await openPipelineEnv(
    await sha256Hex(KEY),
    allowRobotsUpstream(pageFixture),
  );
  const res = await requestOpen(env, KEY, "https://example.com/article");
  const body = (await res.json()) as OpenResponse;
  return { res, body, calls };
}

describe("open pipeline (integration)", () => {
  it("returns a snapshot with a real post_form ActionRef from the fixture", async () => {
    const { res, body } = await openPostForm();
    expect(res.status).toBe(200);
    expect(body.capabilities_url).toBe("/v1/capabilities");

    const postForms = body.snapshot.actions.filter((a) => a.kind === "post_form");
    expect(postForms).toHaveLength(1);
    const action = postForms[0] as ActionRef;
    expect(action.ref.startsWith("act_")).toBe(true);
    expect(action.target_url).toBe("https://example.com/submit");
    expect(action.method).toBe("POST");
    const fieldNames = (action.fields ?? []).map((f) => f.name);
    expect(fieldNames).toContain("title");
    expect(fieldNames).toContain("body");
  });

  it("wraps markdown in the BEGIN/END UNTRUSTED boundary and marks metadata untrusted", async () => {
    const { body } = await openPostForm();
    expect(body.snapshot.markdown).toContain("BEGIN UNTRUSTED WEBPAGE CONTENT");
    expect(body.snapshot.markdown).toContain("END UNTRUSTED WEBPAGE CONTENT");
    expect(body.snapshot.metadata.trust_level).toBe("untrusted");
  });

  it("snapshot_token verifies as HMAC-SHA256(SERVER_SECRET, id|owner_hash|expires_at)", async () => {
    const { body } = await openPostForm();
    const expected = await signSnapshotToken(
      "test-server-secret",
      body.snapshot.id,
      body.snapshot.owner_hash,
      body.snapshot.expires_at,
    );
    expect(body.snapshot_token).toBe(expected);
  });

  it("storage round-trip preserves actions; owner_hash equals the principal hash", async () => {
    const { env, db } = await openPipelineEnv(
      await sha256Hex(KEY),
      allowRobotsUpstream(pageFixture),
    );
    const res = await requestOpen(env, KEY, "https://example.com/article");
    expect(res.status).toBe(200);
    const body = (await res.json()) as OpenResponse;

    // owner_hash is exactly the principal_hash the auth middleware derived from the key.
    expect(body.snapshot.owner_hash).toBe(await sha256Hex(KEY));

    // Read back through storage/snapshots.ts and confirm the action map survived.
    const stored = await getSnapshotByIdForOwner(db.DB, body.snapshot.id, body.snapshot.owner_hash);
    expect(stored).not.toBeNull();
    expect(stored?.actions.some((a) => a.kind === "post_form" && a.method === "POST")).toBe(true);
    expect(stored?.markdown).toBe(body.snapshot.markdown);
    expect(stored?.truncated).toBe(false);
  });

  it("GET /v1/capabilities still works after the handler-signature change", async () => {
    const { env } = await openPipelineEnv(await sha256Hex(KEY), allowRobotsUpstream(pageFixture));
    const res = await app.request(
      "/v1/capabilities",
      { headers: { Authorization: `Bearer ${KEY}` } },
      env,
    );
    expect(res.status).toBe(200);
  });

  it("robots.txt with 'Disallow: /' -> 403 ROBOTS_DISALLOWED, page never fetched", async () => {
    const { env, calls } = await openPipelineEnv(
      await sha256Hex(KEY),
      upstreamOf(() => new Response("User-agent: *\nDisallow: /", { status: 200 }), pageFixture),
    );
    const res = await requestOpen(env, KEY, "https://example.com/article");
    expect(res.status).toBe(403);
    await expectOpenErrorCode(res, "ROBOTS_DISALLOWED");
    expect(calls.every((u) => u.endsWith("/robots.txt"))).toBe(true);
  });

  it("robots.txt 5xx -> 403 ROBOTS_UNREACHABLE (fail_closed default)", async () => {
    const { env } = await openPipelineEnv(
      await sha256Hex(KEY),
      upstreamOf(() => new Response("boom", { status: 500 }), pageFixture),
    );
    const res = await requestOpen(env, KEY, "https://example.com/article");
    expect(res.status).toBe(403);
    await expectOpenErrorCode(res, "ROBOTS_UNREACHABLE");
  });

  it("upstream network failure -> 502 UPSTREAM_FAILURE", async () => {
    const { env } = await openPipelineEnv(await sha256Hex(KEY), (url) =>
      url.endsWith("/robots.txt")
        ? Promise.resolve(new Response("", { status: 404 }))
        : Promise.reject(new Error("net down")),
    );
    const res = await requestOpen(env, KEY, "https://example.com/article");
    expect(res.status).toBe(502);
    await expectOpenErrorCode(res, "UPSTREAM_FAILURE");
  });

  it("non-HTML content-type -> 422 UNSUPPORTED_CONTENT_TYPE", async () => {
    const { env } = await openPipelineEnv(
      await sha256Hex(KEY),
      upstreamOf(
        () => new Response("", { status: 404 }),
        () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }),
      ),
    );
    const res = await requestOpen(env, KEY, "https://example.com/api");
    expect(res.status).toBe(422);
    await expectOpenErrorCode(res, "UNSUPPORTED_CONTENT_TYPE");
  });

  it("SSRF precheck denial -> 400 INVALID_INPUT, fetchFn not called", async () => {
    const { env, calls } = await openPipelineEnv(
      await sha256Hex(KEY),
      () => {
        throw new Error("should not be reached");
      },
      { ssrfDeny: true },
    );
    const res = await requestOpen(env, KEY, "https://example.com/article");
    expect(res.status).toBe(400);
    await expectOpenErrorCode(res, "INVALID_INPUT");
    expect(calls).toHaveLength(0);
  });

  it("malformed body (missing url) -> 400 INVALID_INPUT", async () => {
    const { env, calls } = await openPipelineEnv(
      await sha256Hex(KEY),
      allowRobotsUpstream(pageFixture),
    );
    const res = await app.request(
      "/v1/open",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ wrong: "shape" }),
      },
      env,
    );
    expect(res.status).toBe(400);
    await expectOpenErrorCode(res, "INVALID_INPUT");
    expect(calls).toHaveLength(0);
  });

  it("page exceeding the 20000-element parser cap -> 413 RESOURCE_LIMIT_EXCEEDED", async () => {
    const bigHtml = `<html><body>${"<div></div>".repeat(20100)}</body></html>`;
    const { env } = await openPipelineEnv(
      await sha256Hex(KEY),
      upstreamOf(
        () => new Response("", { status: 404 }),
        () => new Response(bigHtml, { status: 200, headers: { "content-type": "text/html" } }),
      ),
    );
    const res = await requestOpen(env, KEY, "https://example.com/huge");
    expect(res.status).toBe(413);
    await expectOpenErrorCode(res, "RESOURCE_LIMIT_EXCEEDED");
  });
});
