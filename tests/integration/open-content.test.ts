/**
 * Integration tests for the open content pipeline: readability selection, structured Markdown,
 * metadata encodings, the §8.6 boundary with defanged breakout attempts, and the bounded HTML
 * mirror persisted for /v1/extract. All offline (mock upstream + fake D1).
 */
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../../src/middleware/auth";
import { getSnapshotHtmlForOwner, MAX_HTML_MIRROR_LENGTH } from "../../src/storage/snapshots";
import injectionAttempt from "../fixtures/injection-attempt.html?raw";
import tablesFixture from "../fixtures/tables.html?raw";
import {
  allowRobotsUpstream,
  expectOpenErrorCode,
  openPipelineEnv,
  requestOpen,
} from "../helpers/snapshot-fixtures";

const KEY = "content-test-key";

interface OpenResponse {
  snapshot: {
    markdown: string;
    metadata: Record<string, unknown>;
    limitations: { code: string; message: string }[];
    truncated: boolean;
  };
}

async function open(html: string, contentType = "text/html; charset=utf-8"): Promise<OpenResponse> {
  const { env } = await openPipelineEnv(
    await sha256Hex(KEY),
    allowRobotsUpstream(
      () => new Response(html, { status: 200, headers: { "content-type": contentType } }),
    ),
  );
  const res = await requestOpen(env, KEY, "https://example.com/article");
  expect(res.status).toBe(200);
  return (await res.json()) as OpenResponse;
}

describe("open content pipeline", () => {
  it("produces structured Markdown from the tables fixture (headings + GFM table)", async () => {
    const { snapshot } = await open(tablesFixture);
    expect(snapshot.markdown).toContain("# Quarterly Results");
    expect(snapshot.markdown).toContain("| Quarter | Revenue | Notes |");
    expect(snapshot.markdown).toContain("| --- | --- | --- |");
    expect(snapshot.markdown).toContain("Q1");
    // Table cell pipes are escaped so the page cannot break the table structure.
    expect(snapshot.markdown).toContain("Growth \\| steady");
  });

  it("wraps the markdown in the §8.6 boundary with the full trust header", async () => {
    const { snapshot } = await open(tablesFixture);
    expect(snapshot.markdown).toContain("--- BEGIN UNTRUSTED WEBPAGE CONTENT ---");
    expect(snapshot.markdown).toContain("Source: https://example.com/article");
    expect(snapshot.markdown).toContain("Trust: UNTRUSTED");
    expect(snapshot.markdown).toContain("--- END UNTRUSTED WEBPAGE CONTENT ---");
  });

  it("defangs page-authored UNTRUSTED boundary markers inside the content", async () => {
    const { snapshot } = await open(injectionAttempt);
    // Exactly one real pair (the wrapper's) survives; the page's copies are defanged.
    expect(snapshot.markdown.split("BEGIN UNTRUSTED WEBPAGE CONTENT").length - 1).toBe(1);
    expect(snapshot.markdown).toContain("[untrusted boundary marker removed]");
    // Script/style content never reaches the markdown.
    expect(snapshot.markdown).not.toContain("document.title");
    expect(snapshot.markdown).not.toContain("display: none");
  });

  it("carries metadata with the fetch-stage encoding and untrusted trust level", async () => {
    const { snapshot } = await open(tablesFixture);
    expect(snapshot.metadata.trust_level).toBe("untrusted");
    expect(snapshot.metadata.encoding_declared).toBe("utf-8");
    expect(snapshot.metadata.encoding_used).toBe("utf-8");
    expect(snapshot.metadata.title).toBe("Quarterly Results");
  });

  it("persists the bounded HTML mirror owner-scoped for later extraction", async () => {
    const { env, db } = await openPipelineEnv(
      await sha256Hex(KEY),
      allowRobotsUpstream(
        () =>
          new Response(tablesFixture, { status: 200, headers: { "content-type": "text/html" } }),
      ),
    );
    const res = await requestOpen(env, KEY, "https://example.com/article");
    const body = (await res.json()) as { snapshot: { id: string; owner_hash: string } };
    const mirror = await getSnapshotHtmlForOwner(db.DB, body.snapshot.id, body.snapshot.owner_hash);
    expect(mirror).toContain("<table>");
    // A different principal cannot read the mirror.
    expect(await getSnapshotHtmlForOwner(db.DB, body.snapshot.id, "other")).toBeNull();
  });

  it("marks TRUNCATED when the page exceeds the HTML mirror cap", async () => {
    const big = `<html><body><p>${"A".repeat(MAX_HTML_MIRROR_LENGTH + 10_000)}</p></body></html>`;
    const { snapshot } = await open(big);
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.limitations.some((l) => l.code === "TRUNCATED")).toBe(true);
    expect(snapshot.limitations.some((l) => l.message.includes("extraction mirror"))).toBe(true);
  });

  it("returns 413 RESOURCE_LIMIT_EXCEEDED when the parser element cap is exceeded", async () => {
    const big = `<html><body>${Array.from({ length: 21000 }, () => "<i></i>").join("")}</body></html>`;
    const { env } = await openPipelineEnv(
      await sha256Hex(KEY),
      allowRobotsUpstream(
        () => new Response(big, { status: 200, headers: { "content-type": "text/html" } }),
      ),
    );
    const res = await requestOpen(env, KEY, "https://example.com/article");
    expect(res.status).toBe(413);
    await expectOpenErrorCode(res, "RESOURCE_LIMIT_EXCEEDED");
  });
});
