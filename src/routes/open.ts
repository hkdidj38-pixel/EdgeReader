/**
 * Responsibility: POST /v1/open — the open pipeline. Validates the request, canonicalizes the
 * URL, runs the SSRF precheck, fetches via core/fetcher.ts (which enforces robots + per-hop
 * SSRF re-validation), parses once via core/parser.ts, builds the action map, extracts
 * metadata, persists the signed snapshot via storage/snapshots.ts, and returns it wrapped in
 * the §8.6 UNTRUSTED boundary. Maps every failure to the §9 error taxonomy. No direct fetch()
 * and no direct SQL here.
 */
import type { Handler } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { parseConfig } from "../config";
import { buildActionMap } from "../core/action-map";
import { fetchPage } from "../core/fetcher";
import { toMarkdown } from "../core/markdown";
import { extractMetadata } from "../core/metadata";
import { parseHtml } from "../core/parser";
import { canonicalize } from "../core/url-policy";
import { OpenRequestSchema } from "../schemas/open";
import { wrapUntrusted } from "../security/prompt-boundary";
import { ssrfCheck } from "../security/ssrf";
import { insertSnapshot, signSnapshotToken } from "../storage/snapshots";
import type { AppEnv, Limitation, Snapshot } from "../types";

/** §9 error taxonomy: code -> HTTP status. */
const STATUS_BY_CODE: Record<string, number> = {
  INVALID_INPUT: 400,
  UNSUPPORTED_CAPABILITY: 422,
  UNSUPPORTED_CONTENT_TYPE: 422,
  ACCESS_DENIED: 403,
  ROBOTS_DISALLOWED: 403,
  ROBOTS_UNREACHABLE: 403,
  AUTHORIZATION_REQUIRED: 403,
  AUTHORIZATION_INVALID: 403,
  SNAPSHOT_EXPIRED: 404,
  SNAPSHOT_NOT_FOUND: 404,
  INVALID_ACTION_REFERENCE: 404,
  UPSTREAM_FAILURE: 502,
  TIMEOUT: 504,
  RESOURCE_LIMIT_EXCEEDED: 413,
  RATE_LIMITED: 429,
  SENSITIVE_FORM_DENIED: 403,
  FIELD_NOT_EDITABLE: 400,
};

function errorBody(
  code: string,
  message: string,
  details?: Record<string, unknown>,
): {
  error: {
    code: string;
    message: string;
    request_id: string;
    retryable: boolean;
    details?: Record<string, unknown>;
  };
} {
  return {
    error: {
      code,
      message,
      request_id: `req_${crypto.randomUUID()}`,
      retryable: false,
      ...(details !== undefined ? { details } : {}),
    },
  };
}

export const openHandler: Handler<AppEnv> = async (c) => {
  // 1. Defense in depth: the auth middleware must have derived the principal hash. A handler
  //    reached without it (misconfiguration) fails closed instead of writing unowned snapshots.
  const principalHash = c.get("principal_hash");
  if (principalHash === undefined || principalHash === "") {
    return c.json(errorBody("ACCESS_DENIED", "Authentication required."), 403);
  }

  // 2. Validate the body against the §13 schema.
  let rawBody: unknown = null;
  try {
    rawBody = await c.req.json();
  } catch {
    rawBody = null;
  }
  const parsedBody = OpenRequestSchema.safeParse(rawBody);
  if (!parsedBody.success) {
    return c.json(errorBody("INVALID_INPUT", "Body must be { url: string }."), 400);
  }

  // Deployment config; parseConfig throws (fail closed) when SERVER_SECRET is missing.
  const config = parseConfig(c.env as unknown as Record<string, string | undefined>);

  // 3. Canonicalize the URL — the SSRF choke point (rejects credentials, non-http(s) schemes,
  //    non-standard ports, blocked hosts, private IP literals).
  const canon = canonicalize(parsedBody.data.url);
  if (canon.error !== null || canon.url === null) {
    return c.json(errorBody("INVALID_INPUT", canon.error?.message ?? "Invalid URL."), 400);
  }
  const target = canon.url;

  // 4. SSRF precheck (node:dns resolve4/resolve6, all answers validated). Fail closed; the
  //    fetcher re-validates every hop.
  const ssrfFn = c.env.ssrfFn ?? ((host: string) => ssrfCheck(host));
  const ssrfDecision = await ssrfFn(target.hostname, 0);
  if (ssrfDecision.decision !== "allow") {
    return c.json(
      errorBody("INVALID_INPUT", "Target host is not allowed.", {
        ssrf_decision: ssrfDecision.reason,
      }),
      400,
    );
  }

  // 5+6. Fetch via core/fetcher.ts only — robots enforcement (ROBOTS_DISALLOWED /
  //      ROBOTS_UNREACHABLE) happens inside the fetch pipeline per authority change.
  const fetchFn = c.env.fetchFn ?? fetch;
  const fetched = await fetchPage(target.href, fetchFn, {
    ssrf: ssrfFn,
    robotsPolicy: config.robotsPolicy,
  });
  if ("error" in fetched) {
    const code = fetched.error.code;
    const status = (STATUS_BY_CODE[code] ?? 502) as ContentfulStatusCode;
    return c.json(
      errorBody(code, fetched.error.message ?? "Fetch failed.", fetched.error.details),
      status,
    );
  }

  // 7. One parse derives everything (markdown, links, forms, metadata input).
  const parsedPage = parseHtml(fetched.html, fetched.finalUrl);
  if ("error" in parsedPage) {
    const status = (STATUS_BY_CODE[parsedPage.error.code] ?? 413) as ContentfulStatusCode;
    return c.json(errorBody(parsedPage.error.code, "Page exceeded parser limits."), status);
  }

  // 8. Action map: snapshot-scoped refs with canonical targets and deny-category risks.
  const actionMap = await buildActionMap(parsedPage, fetched.finalUrl);

  // 9. Metadata (separate structured field; trust_level: "untrusted").
  const metadata = extractMetadata(parsedPage.root, fetched.finalUrl);

  // 10-12. Signed snapshot + persistence. The snapshot token binds id|owner_hash|expires_at
  //        with SERVER_SECRET (base64url HMAC-SHA256).
  const snapshotId = crypto.randomUUID();
  const fetchedAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + config.snapshotTtlSeconds * 1000).toISOString();
  const snapshotToken = await signSnapshotToken(
    config.serverSecret,
    snapshotId,
    principalHash,
    expiresAt,
  );

  // Page content is untrusted data: wrap markdown in the §8.6 boundary before storing/returning.
  const markdown = wrapUntrusted(toMarkdown(parsedPage.root), fetched.finalUrl, fetchedAt);
  const limitations: Limitation[] = actionMap.truncated
    ? [
        {
          code: "TRUNCATED",
          message: "Action map exceeded deployment caps; some actions were not included.",
        },
      ]
    : [];

  const snapshot: Snapshot = {
    id: snapshotId,
    owner_hash: principalHash,
    source_url: fetched.finalUrl,
    fetched_at: fetchedAt,
    expires_at: expiresAt,
    markdown,
    metadata,
    actions: actionMap.actions,
    limitations,
    truncated: actionMap.truncated,
  };

  // DB binding is guaranteed by wrangler.toml; absence is a deployment error that fails closed
  // (uncaught -> 500) rather than silently skipping persistence.
  await insertSnapshot(c.env.DB as D1Database, snapshot);

  // 13. Response: snapshot + snapshot_token + capabilities_url.
  return c.json(
    {
      snapshot,
      snapshot_token: snapshotToken,
      capabilities_url: "/v1/capabilities",
    },
    200,
  );
};
