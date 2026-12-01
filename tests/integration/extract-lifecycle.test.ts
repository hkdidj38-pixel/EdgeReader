/**
 * Integration tests for the extract lifecycle (AGENT.md Phase 3/5 gate): open -> snapshot ->
 * /v1/extract with ownership + snapshot-token verification, bounded results, cursor pagination,
 * and expired/missing/foreign snapshot handling. All offline.
 */
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../../src/middleware/auth";
import {
  allowRobotsUpstream,
  expectOpenErrorCode,
  openPipelineEnv,
  requestExtract,
  requestOpen,
} from "../helpers/snapshot-fixtures";

const KEY = "extract-test-key";
const OTHER_KEY = "other-principal-key";

interface ExtractResponse {
  snapshot_id: string;
  results: {
    selector: string;
    total_matches: number;
    returned: { tag: string; text: string; attributes: Record<string, string> }[];
  }[];
  next_cursor: string | null;
  truncated: boolean;
}

const PAGE = `<html><head><title>Extract target</title></head><body>
  <article>
    <h1>Headline</h1>
    <p class="lead">First paragraph</p>
    <p>Second paragraph</p>
    <p>Third paragraph</p>
    <a href="https://example.com/one">One</a>
    <a href="https://example.com/two">Two</a>
  </article>
</body></html>`;

async function openSnapshot(configuredKeys?: string) {
  const keys = configuredKeys ?? (await sha256Hex(KEY));
  const { env, db } = await openPipelineEnv(
    keys,
    allowRobotsUpstream(
      () => new Response(PAGE, { status: 200, headers: { "content-type": "text/html" } }),
    ),
  );
  const res = await requestOpen(env, KEY, "https://example.com/extract-me");
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    snapshot: { id: string; owner_hash: string };
    snapshot_token: string;
  };
  return { env, db, snapshotId: body.snapshot.id, token: body.snapshot_token };
}

describe("extract lifecycle", () => {
  it("extract returns results for the requested selectors with safe attributes", async () => {
    const { env, snapshotId, token } = await openSnapshot();
    const res = await requestExtract(env, KEY, {
      snapshot_id: snapshotId,
      snapshot_token: token,
      selectors: ["h1", "a"],
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as ExtractResponse;
    expect(body.snapshot_id).toBe(snapshotId);
    expect(body.results[0]?.selector).toBe("h1");
    expect(body.results[0]?.returned[0]?.text).toBe("Headline");
    expect(body.results[1]?.total_matches).toBe(2);
    expect(body.results[1]?.returned[0]?.attributes.href).toBe("https://example.com/one");
    expect(body.next_cursor).toBeNull();
    expect(body.truncated).toBe(false);
  });

  it("max_results bounds results and next_cursor supports continuation", async () => {
    const { env, snapshotId, token } = await openSnapshot();
    const page1 = await requestExtract(env, KEY, {
      snapshot_id: snapshotId,
      snapshot_token: token,
      selectors: ["p"],
      max_results: 2,
    });
    const body1 = (await page1.json()) as ExtractResponse;
    expect(body1.results[0]?.returned).toHaveLength(2);
    expect(body1.next_cursor).toBe("2");

    const page2 = await requestExtract(env, KEY, {
      snapshot_id: snapshotId,
      snapshot_token: token,
      selectors: ["p"],
      max_results: 2,
      cursor: body1.next_cursor ?? "",
    });
    const body2 = (await page2.json()) as ExtractResponse;
    expect(body2.results[0]?.returned.map((m) => m.text)).toEqual(["Third paragraph"]);
    expect(body2.next_cursor).toBeNull();
  });

  it("a different (valid) principal cannot extract from a foreign snapshot (404, indistinguishable)", async () => {
    // Both principals are valid API keys; the second authenticates cleanly and still gets 404.
    const { env, snapshotId } = await openSnapshot(
      `${await sha256Hex(KEY)},${await sha256Hex(OTHER_KEY)}`,
    );
    const res = await requestExtract(env, OTHER_KEY, {
      snapshot_id: snapshotId,
      snapshot_token: "forged",
      selectors: ["h1"],
    });
    expect(res.status).toBe(404);
    await expectOpenErrorCode(res, "SNAPSHOT_NOT_FOUND");
  });

  it("a tampered snapshot_token -> AUTHORIZATION_INVALID", async () => {
    const { env, snapshotId } = await openSnapshot();
    const res = await requestExtract(env, KEY, {
      snapshot_id: snapshotId,
      snapshot_token: "forged-token",
      selectors: ["h1"],
    });
    expect(res.status).toBe(403);
    await expectOpenErrorCode(res, "AUTHORIZATION_INVALID");
  });

  it("an unknown snapshot id -> 404 SNAPSHOT_NOT_FOUND", async () => {
    const { env } = await openSnapshot();
    const res = await requestExtract(env, KEY, {
      snapshot_id: "11111111-2222-4333-8444-555555555555",
      snapshot_token: "anything",
      selectors: ["h1"],
    });
    expect(res.status).toBe(404);
    await expectOpenErrorCode(res, "SNAPSHOT_NOT_FOUND");
  });

  it("an expired snapshot -> 404 SNAPSHOT_NOT_FOUND", async () => {
    const { env, db } = await openPipelineEnv(
      await sha256Hex(KEY),
      allowRobotsUpstream(
        () => new Response(PAGE, { status: 200, headers: { "content-type": "text/html" } }),
      ),
      { deploymentOverrides: { SNAPSHOT_TTL_SECONDS: "1" } },
    );
    const res = await requestOpen(env, KEY, "https://example.com/short-ttl");
    const body = (await res.json()) as { snapshot: { id: string }; snapshot_token: string };
    // Simulate TTL passing before the extract request.
    const row = db.snapshots.get(body.snapshot.id);
    if (row === undefined) throw new Error("row missing");
    row.expires_at = new Date(Date.now() - 1000).toISOString();
    const extract = await requestExtract(env, KEY, {
      snapshot_id: body.snapshot.id,
      snapshot_token: body.snapshot_token,
      selectors: ["h1"],
    });
    expect(extract.status).toBe(404);
    await expectOpenErrorCode(extract, "SNAPSHOT_NOT_FOUND");
  });

  it("malformed request body -> 400 INVALID_INPUT", async () => {
    const { env, snapshotId, token } = await openSnapshot();
    const res = await requestExtract(env, KEY, {
      snapshot_id: snapshotId,
      snapshot_token: token,
      // 21 selectors exceeds the schema cap of 20.
      selectors: Array.from({ length: 21 }, (_v, i) => `s${i}`),
    });
    expect(res.status).toBe(400);
    await expectOpenErrorCode(res, "INVALID_INPUT");
  });
});
