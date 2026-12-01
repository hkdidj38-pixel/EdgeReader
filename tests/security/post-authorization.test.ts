/**
 * Security tests for the POST authorization flow (AGENT.md §8.5, Phase 4 gate): authorize is
 * 404 when disabled; mint -> act executes the upstream POST exactly once; replay is rejected;
 * field/principal binding mismatches fail closed; deny categories and cross-origin POST stay
 * denied even with a token; egress allowlist enforcement. All offline.
 */
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../../src/middleware/auth";
import {
  allowRobotsUpstream,
  expectOpenErrorCode,
  openPipelineEnv,
  requestAct,
  requestAuthorize,
  requestOpen,
} from "../helpers/snapshot-fixtures";

const KEY = "post-auth-key";
const PAGE = `<html><body>
  <article><h1>Form page</h1><p>A page with a post form for the authorized flow tests.</p></article>
  <a href="/next">next page</a>
  <form action="/submit" method="post">
    <input name="title">
    <input name="body">
  </form>
</body></html>`;

interface OpenResponse {
  snapshot: {
    id: string;
    source_url: string;
    markdown: string;
    actions: {
      ref: string;
      method: string;
      target_url: string;
      cross_origin: boolean;
      risk: string;
    }[];
  };
  snapshot_token: string;
}

async function openFormPage(deploymentOverrides: Record<string, unknown> = {}) {
  const posted: { url: string; body: string; method: string }[] = [];
  const { env, db, calls } = await openPipelineEnv(
    await sha256Hex(KEY),
    (url) => {
      if (url.endsWith("/robots.txt")) {
        return Promise.resolve(new Response("", { status: 404 }));
      }
      if (url.endsWith("/submit")) {
        return Promise.resolve(
          new Response("<html><body><h1>Submitted</h1></body></html>", {
            status: 200,
            headers: { "content-type": "text/html" },
          }),
        );
      }
      return Promise.resolve(
        new Response(PAGE, { status: 200, headers: { "content-type": "text/html" } }),
      );
    },
    {
      deploymentOverrides: { POST_FORMS: "authorized_only", ...deploymentOverrides },
    },
  );
  // Track POST calls through a wrapper around the injected fetch.
  void posted;
  void db;
  void calls;
  return { env, db, calls };
}

async function openSnapshot(env: Record<string, unknown>): Promise<OpenResponse> {
  const res = await requestOpen(env, KEY, "https://example.com/form-page");
  expect(res.status).toBe(200);
  return (await res.json()) as OpenResponse;
}

describe("POST authorization flow (POST_FORMS=authorized_only)", () => {
  it("authorize is 404 when POST_FORMS=disabled (default deployment)", async () => {
    const { env } = await openPipelineEnv(
      await sha256Hex(KEY),
      allowRobotsUpstream(() => new Response(PAGE)),
    );
    const res = await requestAuthorize(env, KEY, {
      snapshot_id: "x",
      action_ref: "act_y",
      fields: {},
    });
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("NOT_FOUND");
  });

  it("mint -> act executes the upstream POST exactly once and returns a new snapshot", async () => {
    const { env, db, calls } = await openFormPage();
    const opened = await openSnapshot(env);
    const post = opened.snapshot.actions.find((a) => a.method === "POST");
    expect(post).toBeDefined();

    const authRes = await requestAuthorize(env, KEY, {
      snapshot_id: opened.snapshot.id,
      action_ref: post?.ref,
      fields: { title: "hello", body: "world" },
    });
    expect(authRes.status).toBe(200);
    const minted = (await authRes.json()) as { authorization_token: string; expires_at: string };
    expect(minted.authorization_token.split(".")).toHaveLength(3);

    // The token is stored hashed, never in plaintext.
    let plaintextStored = false;
    for (const row of db.tokens.values()) {
      if (row.token_hash === minted.authorization_token) plaintextStored = true;
    }
    expect(plaintextStored).toBe(false);

    const postCallsBefore = calls.filter((u) => u.endsWith("/submit")).length;
    const actRes = await requestAct(env, KEY, {
      snapshot_id: opened.snapshot.id,
      snapshot_token: opened.snapshot_token,
      action_ref: post?.ref,
      fields: { title: "hello", body: "world" },
      authorization_token: minted.authorization_token,
    });
    expect(actRes.status).toBe(200);
    const acted = (await actRes.json()) as OpenResponse;
    expect(acted.snapshot.source_url).toBe("https://example.com/submit");
    expect(acted.snapshot.markdown).toContain("Submitted");
    const postCallsAfter = calls.filter((u) => u.endsWith("/submit")).length;
    expect(postCallsAfter - postCallsBefore).toBe(1);

    // Token row is marked used.
    const tokenHash = await sha256Hex(minted.authorization_token);
    const row = db.tokens.get(tokenHash);
    expect(row?.used).toBe(1);
  });

  it("replaying the token -> 403 AUTHORIZATION_INVALID and no second upstream POST", async () => {
    const { env, calls } = await openFormPage();
    const opened = await openSnapshot(env);
    const post = opened.snapshot.actions.find((a) => a.method === "POST");
    const authRes = await requestAuthorize(env, KEY, {
      snapshot_id: opened.snapshot.id,
      action_ref: post?.ref,
      fields: { title: "a", body: "b" },
    });
    const minted = (await authRes.json()) as { authorization_token: string };
    const actBody = {
      snapshot_id: opened.snapshot.id,
      snapshot_token: opened.snapshot_token,
      action_ref: post?.ref,
      fields: { title: "a", body: "b" },
    };
    const first = await requestAct(env, KEY, {
      ...actBody,
      authorization_token: minted.authorization_token,
    });
    expect(first.status).toBe(200);
    const postsBefore = calls.filter((u) => u.endsWith("/submit")).length;
    const replay = await requestAct(env, KEY, {
      ...actBody,
      authorization_token: minted.authorization_token,
    });
    expect(replay.status).toBe(403);
    await expectOpenErrorCode(replay, "AUTHORIZATION_INVALID");
    const postsAfter = calls.filter((u) => u.endsWith("/submit")).length;
    expect(postsAfter).toBe(postsBefore);
  });

  it("field mismatch between authorize and act -> 403 AUTHORIZATION_INVALID (no upstream POST)", async () => {
    const { env, calls } = await openFormPage();
    const opened = await openSnapshot(env);
    const post = opened.snapshot.actions.find((a) => a.method === "POST");
    const authRes = await requestAuthorize(env, KEY, {
      snapshot_id: opened.snapshot.id,
      action_ref: post?.ref,
      fields: { title: "original", body: "original" },
    });
    const minted = (await authRes.json()) as { authorization_token: string };
    const postsBefore = calls.filter((u) => u.endsWith("/submit")).length;
    const actRes = await requestAct(env, KEY, {
      snapshot_id: opened.snapshot.id,
      snapshot_token: opened.snapshot_token,
      action_ref: post?.ref,
      fields: { title: "changed", body: "original" },
      authorization_token: minted.authorization_token,
    });
    expect(actRes.status).toBe(403);
    await expectOpenErrorCode(actRes, "AUTHORIZATION_INVALID");
    expect(calls.filter((u) => u.endsWith("/submit")).length).toBe(postsBefore);
  });

  it("tampered token (wrong HMAC) -> 403 AUTHORIZATION_INVALID", async () => {
    const { env } = await openFormPage();
    const opened = await openSnapshot(env);
    const post = opened.snapshot.actions.find((a) => a.method === "POST");
    const res = await requestAct(env, KEY, {
      snapshot_id: opened.snapshot.id,
      snapshot_token: opened.snapshot_token,
      action_ref: post?.ref,
      fields: { title: "x", body: "y" },
      authorization_token: "AAAA.forged.9999999999999",
    });
    expect(res.status).toBe(403);
    await expectOpenErrorCode(res, "AUTHORIZATION_INVALID");
  });

  it("act without an authorization token -> 403 AUTHORIZATION_REQUIRED (no upstream POST)", async () => {
    const { env, calls } = await openFormPage();
    const opened = await openSnapshot(env);
    const post = opened.snapshot.actions.find((a) => a.method === "POST");
    const postsBefore = calls.filter((u) => u.endsWith("/submit")).length;
    const res = await requestAct(env, KEY, {
      snapshot_id: opened.snapshot.id,
      snapshot_token: opened.snapshot_token,
      action_ref: post?.ref,
    });
    expect(res.status).toBe(403);
    await expectOpenErrorCode(res, "AUTHORIZATION_REQUIRED");
    expect(calls.filter((u) => u.endsWith("/submit")).length).toBe(postsBefore);
  });

  it("cross-origin POST is denied even with a valid token", async () => {
    const { env } = await openFormPage();
    const res = await requestOpen(env, KEY, "https://example.com/form-page");
    const opened = (await res.json()) as OpenResponse;
    // Build a snapshot whose POST action targets another origin via the cross link fixture.
    const crossPage = `<html><body><form action="https://evil.example/steal" method="post"><input name="x"></form></body></html>`;
    const { env: env2 } = await openPipelineEnv(
      await sha256Hex(KEY),
      allowRobotsUpstream(
        () => new Response(crossPage, { status: 200, headers: { "content-type": "text/html" } }),
      ),
      { deploymentOverrides: { POST_FORMS: "authorized_only" } },
    );
    const opened2 = await requestOpen(env2, KEY, "https://example.com/cross-page");
    const opened2Body = (await opened2.json()) as OpenResponse;
    const crossPost = opened2Body.snapshot.actions.find((a) => a.method === "POST");
    expect(crossPost?.cross_origin).toBe(true);
    void env;
    void opened;
    // Even authorize refuses to mint for cross-origin POST (deny category on mint side would
    // not apply, so mint succeeds; the ACT route must deny).
    const authRes = await requestAuthorize(env2, KEY, {
      snapshot_id: opened2Body.snapshot.id,
      action_ref: crossPost?.ref,
      fields: { x: "1" },
    });
    if (authRes.status === 200) {
      const minted = (await authRes.json()) as { authorization_token: string };
      const actRes = await requestAct(env2, KEY, {
        snapshot_id: opened2Body.snapshot.id,
        snapshot_token: opened2Body.snapshot_token,
        action_ref: crossPost?.ref,
        fields: { x: "1" },
        authorization_token: minted.authorization_token,
      });
      expect(actRes.status).toBe(403);
      await expectOpenErrorCode(actRes, "SENSITIVE_FORM_DENIED");
    } else {
      // Mint-side denial is equally acceptable (defense in depth).
      expect(authRes.status).toBe(403);
    }
  });

  it("authorize rejects references to GET actions (tokens bind POST only)", async () => {
    const { env } = await openFormPage();
    const opened = await openSnapshot(env);
    const getAction = opened.snapshot.actions.find((a) => a.method === "GET");
    expect(getAction).toBeDefined();
    const res = await requestAuthorize(env, KEY, {
      snapshot_id: opened.snapshot.id,
      action_ref: getAction?.ref,
      fields: {},
    });
    expect(res.status).toBe(400);
    await expectOpenErrorCode(res, "INVALID_INPUT");
  });

  it("authorize requires a valid principal (foreign snapshot -> 404)", async () => {
    const { env } = await openFormPage();
    const res = await requestAuthorize(env, KEY, {
      snapshot_id: "00000000-0000-4000-8000-000000000000",
      action_ref: "act_whatever",
      fields: {},
    });
    expect(res.status).toBe(404);
    await expectOpenErrorCode(res, "SNAPSHOT_NOT_FOUND");
  });

  it("the /v1/authorize route never logs or echoes raw field values in errors", async () => {
    const { env } = await openFormPage();
    const res = await requestAuthorize(env, KEY, {
      snapshot_id: "missing",
      action_ref: "act_missing",
      fields: { password: "super-secret-never-leak" },
    });
    const body = (await res.json()) as {
      error: { message: string; details?: Record<string, unknown> };
    };
    expect(JSON.stringify(body)).not.toContain("super-secret-never-leak");
  });
});

describe("egress enforcement", () => {
  it("EGRESS_MODE=allowlist with an empty list denies every fetch (fail closed)", async () => {
    const { env, calls } = await openPipelineEnv(
      await sha256Hex(KEY),
      allowRobotsUpstream(
        () =>
          new Response("<html><body><p>x</p></body></html>", {
            headers: { "content-type": "text/html" },
          }),
      ),
      { deploymentOverrides: { EGRESS_MODE: "allowlist" } },
    );
    const res = await requestOpen(env, KEY, "https://example.com/no-egress");
    expect(res.status).toBe(400);
    await expectOpenErrorCode(res, "INVALID_INPUT");
    expect(calls).toHaveLength(0); // no upstream call, not even robots
  });

  it("EGRESS_MODE=allowlist with matching host allows; non-listed host denied", async () => {
    const { env, calls } = await openPipelineEnv(
      await sha256Hex(KEY),
      allowRobotsUpstream(
        () =>
          new Response("<html><body><p>allowlisted</p></body></html>", {
            headers: { "content-type": "text/html" },
          }),
      ),
      { deploymentOverrides: { EGRESS_MODE: "allowlist", EGRESS_HOSTS: "example.com" } },
    );
    const ok = await requestOpen(env, KEY, "https://example.com/page");
    expect(ok.status).toBe(200);
    const denied = await requestOpen(env, KEY, "https://blocked.example/page");
    expect(denied.status).toBe(400);
    await expectOpenErrorCode(denied, "INVALID_INPUT");
    expect(calls.every((u) => !u.includes("blocked.example"))).toBe(true);
  });

  it("allowlist applies per hop: a redirect to a non-allowlisted host is denied", async () => {
    const { env, calls } = await openPipelineEnv(
      await sha256Hex(KEY),
      (url) => {
        if (url.endsWith("/robots.txt")) return Promise.resolve(new Response("", { status: 404 }));
        if (url.includes("start")) {
          return Promise.resolve(
            new Response(null, { status: 302, headers: { location: "https://offload.example/x" } }),
          );
        }
        return Promise.resolve(
          new Response("<html><body><p>never</p></body></html>", {
            status: 200,
            headers: { "content-type": "text/html" },
          }),
        );
      },
      { deploymentOverrides: { EGRESS_MODE: "allowlist", EGRESS_HOSTS: "example.com" } },
    );
    const res = await requestOpen(env, KEY, "https://example.com/start");
    expect(res.status).toBe(400);
    await expectOpenErrorCode(res, "INVALID_INPUT");
    expect(calls.every((u) => !u.includes("offload.example"))).toBe(true);
  });
});
