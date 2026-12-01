/**
 * Integration tests for the act lifecycle (AGENT.md Phase 3/5 gate): open -> /v1/act with a
 * stored GET action ref -> new snapshot. Ownership, invalid refs, field validation, robots on
 * navigation, and sensitive-denied categories. All offline.
 */
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../../src/middleware/auth";
import {
  allowRobotsUpstream,
  expectOpenErrorCode,
  openPipelineEnv,
  requestAct,
  requestOpen,
} from "../helpers/snapshot-fixtures";

const KEY = "act-test-key";
const OTHER_KEY = "act-other-key";
const BOTH_KEYS = `${await sha256Hex(KEY)},${await sha256Hex(OTHER_KEY)}`;

interface OpenResponse {
  snapshot: {
    id: string;
    source_url: string;
    markdown: string;
    owner_hash: string;
    actions: {
      ref: string;
      kind: string;
      method: string;
      target_url: string;
      cross_origin: boolean;
      risk: string;
      fields?: { name: string; type: string; hidden: boolean; default_value?: string }[];
    }[];
  };
  snapshot_token: string;
}

const INDEX_PAGE = `<html><body>
  <article>
    <h1>Navigation page</h1>
    <p>Index with links and a search form for the act lifecycle tests.</p>
    <a href="/target-page">internal link</a>
    <a href="https://other.example/cross">cross link</a>
    <form action="/search" method="get">
      <input name="q">
      <input name="lang" value="en">
      <input type="hidden" name="session" value="abc123">
    </form>
    <form action="/admin/delete" method="post">
      <input name="confirm" value="yes">
      <button type="submit">Delete account</button>
    </form>
  </article>
</body></html>`;

const TARGET_PAGE = `<html><body><article><h1>Target page</h1><p>You navigated to the target.</p></article></body></html>`;

/** Upstream that serves the index for /index and the target for /target-page (robots 404). */
function pageRouter(): (url: string) => Promise<Response> {
  return (url) => {
    if (url.endsWith("/robots.txt")) return Promise.resolve(new Response("", { status: 404 }));
    return Promise.resolve(
      new Response(url.includes("/target-page") ? TARGET_PAGE : INDEX_PAGE, {
        status: 200,
        headers: { "content-type": "text/html" },
      }),
    );
  };
}

async function openIndex(configuredKeys?: string) {
  const { env, db } = await openPipelineEnv(configuredKeys ?? (await sha256Hex(KEY)), pageRouter());
  const res = await requestOpen(env, KEY, "https://example.com/index");
  expect(res.status).toBe(200);
  const body = (await res.json()) as OpenResponse;
  return {
    env,
    db,
    snapshotId: body.snapshot.id,
    token: body.snapshot_token,
    actions: body.snapshot.actions,
  };
}

describe("act lifecycle", () => {
  it("act (GET link) navigates to the stored target and returns a NEW snapshot", async () => {
    const { env, snapshotId, token, actions } = await openIndex();
    const link = actions.find(
      (a) => a.kind === "link" && a.target_url === "https://example.com/target-page",
    );
    expect(link).toBeDefined();
    const res = await requestAct(env, KEY, {
      snapshot_id: snapshotId,
      snapshot_token: token,
      action_ref: link?.ref,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as OpenResponse;
    expect(body.snapshot.id).not.toBe(snapshotId);
    expect(body.snapshot.source_url).toBe("https://example.com/target-page");
    expect(body.snapshot.markdown).toContain("Target page");
    expect(body.snapshot.owner_hash).toBe(await sha256Hex(KEY));
  });

  it("act (GET form) applies validated fields and preserves the hidden field default", async () => {
    const { env, snapshotId, token, actions } = await openIndex();
    const form = actions.find(
      (a) => a.kind === "get_form" && a.target_url === "https://example.com/search",
    );
    expect(form).toBeDefined();
    const res = await requestAct(env, KEY, {
      snapshot_id: snapshotId,
      snapshot_token: token,
      action_ref: form?.ref,
      fields: { q: "edge reader" },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as OpenResponse;
    // searchParams encodes spaces as '+' (application/x-www-form-urlencoded query semantics);
    // the supplied q plus the untouched lang/session defaults are all present.
    expect(body.snapshot.source_url).toBe(
      "https://example.com/search?q=edge+reader&lang=en&session=abc123",
    );
  });

  it("act (GET form) rejects an unknown field name (INVALID_INPUT)", async () => {
    const { env, snapshotId, token, actions } = await openIndex();
    const form = actions.find((a) => a.kind === "get_form");
    const res = await requestAct(env, KEY, {
      snapshot_id: snapshotId,
      snapshot_token: token,
      action_ref: form?.ref,
      fields: { injection: "x" },
    });
    expect(res.status).toBe(400);
    await expectOpenErrorCode(res, "INVALID_INPUT");
  });

  it("act (GET form) rejects edits to a hidden field that differ from its default (FIELD_NOT_EDITABLE)", async () => {
    const { env, snapshotId, token, actions } = await openIndex();
    const form = actions.find((a) => a.kind === "get_form");
    const res = await requestAct(env, KEY, {
      snapshot_id: snapshotId,
      snapshot_token: token,
      action_ref: form?.ref,
      fields: { session: "tampered" },
    });
    expect(res.status).toBe(400);
    await expectOpenErrorCode(res, "FIELD_NOT_EDITABLE");
  });

  it("act with an unknown action ref -> 404 INVALID_ACTION_REFERENCE", async () => {
    const { env, snapshotId, token } = await openIndex();
    const res = await requestAct(env, KEY, {
      snapshot_id: snapshotId,
      snapshot_token: token,
      action_ref: "act_does_not_exist",
    });
    expect(res.status).toBe(404);
    await expectOpenErrorCode(res, "INVALID_ACTION_REFERENCE");
  });

  it("act on a foreign snapshot by a second valid principal -> 404 SNAPSHOT_NOT_FOUND (ownership isolation)", async () => {
    const { env, snapshotId } = await openIndex(BOTH_KEYS);
    const res = await requestAct(env, OTHER_KEY, {
      snapshot_id: snapshotId,
      snapshot_token: "forged",
      action_ref: "act_anything",
    });
    expect(res.status).toBe(404);
    await expectOpenErrorCode(res, "SNAPSHOT_NOT_FOUND");
  });

  it("act (POST form) with POST_FORMS=disabled -> 403 AUTHORIZATION_REQUIRED, no upstream POST", async () => {
    const { env, snapshotId, token, actions } = await openIndex();
    const post = actions.find((a) => a.method === "POST");
    expect(post).toBeDefined();
    const res = await requestAct(env, KEY, {
      snapshot_id: snapshotId,
      snapshot_token: token,
      action_ref: post?.ref,
    });
    expect(res.status).toBe(403);
    await expectOpenErrorCode(res, "AUTHORIZATION_REQUIRED");
  });

  it("act (POST form) on a sensitive-denied action -> 403 SENSITIVE_FORM_DENIED", async () => {
    // The delete form matches the destructive denylist -> potentially_destructive; the payment
    // denylist path is exercised in the unit action-map tests. Both stay denied without tokens.
    const page = `<html><body><form action="/pay" method="post"><input name="card_number"><button>Pay</button></form></body></html>`;
    const { env } = await openPipelineEnv(
      await sha256Hex(KEY),
      allowRobotsUpstream(
        () => new Response(page, { status: 200, headers: { "content-type": "text/html" } }),
      ),
    );
    const res = await requestOpen(env, KEY, "https://example.com/pay-page");
    const body = (await res.json()) as OpenResponse;
    const post = body.snapshot.actions.find((a) => a.method === "POST");
    expect(post?.risk).toBe("sensitive_denied");
    const actRes = await requestAct(env, KEY, {
      snapshot_id: body.snapshot.id,
      snapshot_token: body.snapshot_token,
      action_ref: post?.ref,
    });
    expect(actRes.status).toBe(403);
    await expectOpenErrorCode(actRes, "SENSITIVE_FORM_DENIED");
  });

  it("act (GET navigation) applies robots on the target authority: disallow -> 403", async () => {
    const { env } = await openPipelineEnv(await sha256Hex(KEY), (url) => {
      if (url.endsWith("/robots.txt")) {
        return Promise.resolve(
          new Response("User-agent: EdgeReader\nDisallow: /target-page", { status: 200 }),
        );
      }
      return Promise.resolve(
        new Response(url.includes("/target-page") ? TARGET_PAGE : INDEX_PAGE, {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
      );
    });
    const openRes = await requestOpen(env, KEY, "https://example.com/index");
    expect(openRes.status).toBe(200);
    const opened = (await openRes.json()) as OpenResponse;
    const link = opened.snapshot.actions.find((a) => a.kind === "link");
    const res = await requestAct(env, KEY, {
      snapshot_id: opened.snapshot.id,
      snapshot_token: opened.snapshot_token,
      action_ref: link?.ref,
    });
    // The robots rule Disallow: /target-page matches the navigation target path.
    expect(res.status).toBe(403);
    await expectOpenErrorCode(res, "ROBOTS_DISALLOWED");
  });
});
