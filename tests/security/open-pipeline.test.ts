/**
 * Security tests for the open pipeline's defense-in-depth paths: missing principal_hash,
 * private-IP targets, and fail-closed config. All offline (never-reaching upstream + fake D1).
 */
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../../src/config";
import { sha256Hex } from "../../src/middleware/auth";
import { openHandler } from "../../src/routes/open";
import { expectOpenErrorCode, openPipelineEnv, requestOpen } from "../helpers/snapshot-fixtures";

const KEY = "security-test-key";

/** An upstream that must never be reached; the recorded calls prove it. */
async function unreachableUpstream(): Promise<Response> {
  throw new Error("upstream must not be reached in this test");
}

describe("open pipeline (security)", () => {
  it("missing principal_hash -> ACCESS_DENIED, fetchFn not called (defense in depth)", async () => {
    // Bare app without the auth middleware: the handler must deny on its own.
    const bare = new Hono().post("/v1/open", openHandler);
    const { env, calls } = await openPipelineEnv(await sha256Hex(KEY), unreachableUpstream);
    const res = await bare.request(
      "/v1/open",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: "https://example.com/" }),
      },
      env,
    );
    expect(res.status).toBe(403);
    await expectOpenErrorCode(res, "ACCESS_DENIED");
    expect(calls).toHaveLength(0);
  });

  it("private IP URL -> INVALID_INPUT, fetchFn not called", async () => {
    const { env, calls } = await openPipelineEnv(await sha256Hex(KEY), unreachableUpstream);
    const res = await requestOpen(env, KEY, "http://127.0.0.1/secret");
    expect(res.status).toBe(400);
    await expectOpenErrorCode(res, "INVALID_INPUT");
    expect(calls).toHaveLength(0);
  });

  it("missing SERVER_SECRET at config load -> throws (fail closed)", () => {
    const env = {
      POST_FORMS: "disabled",
      ROBOTS_POLICY: "fail_closed",
      EGRESS_MODE: "public",
      ALLOW_SINGLE_LABEL_HOSTS: "false",
      SNAPSHOT_TTL_SECONDS: "900",
      // SERVER_SECRET deliberately absent
    };
    expect(() => parseConfig(env)).toThrow(/SERVER_SECRET/);
  });

  it("auth middleware still sets principal_hash on the real app path (owner derivation)", async () => {
    // Ownership provenance: with auth in front, the pipeline must not deny.
    const { env, calls } = await openPipelineEnv(await sha256Hex(KEY), unreachableUpstream);
    const res = await requestOpen(env, KEY, "not-a-url");
    // Auth passed (principal derived) and the pipeline rejected the URL itself: INVALID_INPUT.
    expect(res.status).toBe(400);
    await expectOpenErrorCode(res, "INVALID_INPUT");
    expect(calls).toHaveLength(0);
  });

  it("redirect to a second origin whose robots disallows -> ROBOTS_DISALLOWED, page body never read", async () => {
    const calls: string[] = [];
    const { env } = await openPipelineEnv(await sha256Hex(KEY), (url) => {
      calls.push(String(url));
      if (String(url).endsWith("/robots.txt")) {
        const host = new URL(String(url)).hostname;
        if (host === "evil.example") {
          return Promise.resolve(
            new Response("User-agent: EdgeReader\nDisallow: /", { status: 200 }),
          );
        }
        return Promise.resolve(new Response("", { status: 404 }));
      }
      return Promise.resolve(
        new Response(null, { status: 302, headers: { location: "https://evil.example/abscond" } }),
      );
    });
    const res = await requestOpen(env, KEY, "https://trusted.example/start");
    expect(res.status).toBe(403);
    await expectOpenErrorCode(res, "ROBOTS_DISALLOWED");
    // Only the first origin's robots, its redirect, and the second origin's robots were fetched;
    // no page body was ever downloaded from evil.example.
    expect(calls.every((u) => u.endsWith("/robots.txt") || u.includes("trusted.example"))).toBe(
      true,
    );
  });
});
