/**
 * Responsibility: POST /v1/act — resolve a snapshot-scoped action ref (never a client URL),
 * verify snapshot token + ownership + expiry, enforce POST authorization, apply destination
 * security + robots, execute only the supported operation, and return a new snapshot.
 */
import type { Context } from "hono";
import { type Env, loadConfig } from "../config";
import { ApiError, readJson, validateBody } from "../core/errors";
import { fetchPage } from "../core/fetcher";
import { processDocument } from "../core/pipeline";
import { canonicalize } from "../core/url-policy";
import { ActRequestSchema } from "../schemas/act";
import {
  hashFields,
  mintSnapshotToken,
  sha256Hex,
  verifyAuthorization,
  verifySnapshotToken,
} from "../security/authorization";
import { fetchRobots } from "../security/robots";
import { getSnapshotRow, insertSnapshot, rowToSnapshot } from "../storage/snapshots";
import type { ActionRef, Snapshot } from "../types/index";

function buildGetTarget(action: ActionRef, fields: Record<string, string>): string {
  const url = new URL(action.target_url);
  for (const f of action.fields ?? []) {
    if (f.disabled || f.readonly) continue;
    if (f.hidden) {
      if (f.default_value !== undefined) url.searchParams.set(f.name, f.default_value);
      continue;
    }
    const provided = fields[f.name];
    if (provided === undefined) {
      if (f.required) throw new ApiError("FIELD_NOT_EDITABLE", `Missing required field: ${f.name}`);
      continue;
    }
    url.searchParams.set(f.name, provided);
  }
  return url.toString();
}

export function actRoute(env: Env) {
  return async (c: Context): Promise<Response> => {
    const config = loadConfig(env);
    const body = validateBody(ActRequestSchema, await readJson(c));
    const ownerHash = c.get("ownerHash" as never) as string;
    const fields = body.fields ?? {};

    const token = await verifySnapshotToken(body.snapshot_token, env.SERVER_SECRET);
    if (
      !token.valid ||
      !token.payload ||
      token.payload.id !== body.snapshot_id ||
      token.payload.owner !== ownerHash
    ) {
      throw new ApiError("SNAPSHOT_NOT_FOUND", "Snapshot not found.");
    }

    const row = await getSnapshotRow(env.DB, body.snapshot_id, ownerHash);
    if (!row) throw new ApiError("SNAPSHOT_NOT_FOUND", "Snapshot not found.");
    const snapshot = rowToSnapshot(row);
    const action = snapshot.actions.find((a) => a.ref === body.action_ref);
    if (!action) throw new ApiError("INVALID_ACTION_REFERENCE", "Unknown action reference.");
    if (action.risk === "sensitive_denied") {
      throw new ApiError("SENSITIVE_FORM_DENIED", "Sensitive form denied.");
    }

    let method: "GET" | "POST";
    let targetUrl: string;
    let requestBody: string | undefined;

    if (action.kind === "link") {
      method = "GET";
      targetUrl = action.target_url;
    } else if (action.kind === "get_form") {
      method = "GET";
      targetUrl = buildGetTarget(action, fields);
    } else {
      // post_form
      if (config.postForms !== "authorized_only" || !body.authorization_token) {
        throw new ApiError("AUTHORIZATION_REQUIRED", "POST requires a valid authorization token.");
      }
      const verified = await verifyAuthorization(body.authorization_token, env.SERVER_SECRET);
      if (!verified.valid || !verified.payload) {
        throw new ApiError("AUTHORIZATION_INVALID", "Authorization token invalid.");
      }
      const tokenHash = await sha256Hex(body.authorization_token);
      const stored = await env.DB.prepare(
        "SELECT snapshot_id, action_ref, target_origin, method, fields_hash, principal_hash, expires_at, used FROM authorization_tokens WHERE token_hash=?",
      )
        .bind(tokenHash)
        .first<Record<string, unknown>>();
      const fieldsHash = await hashFields(fields);
      if (
        !stored ||
        stored.snapshot_id !== body.snapshot_id ||
        stored.action_ref !== action.ref ||
        stored.target_origin !== action.target_origin ||
        stored.method !== "POST" ||
        stored.fields_hash !== fieldsHash ||
        stored.principal_hash !== ownerHash
      ) {
        throw new ApiError("AUTHORIZATION_INVALID", "Authorization binding mismatch.");
      }
      // Atomic single-use consumption (replay-safe).
      const consumed = await env.DB.prepare(
        "UPDATE authorization_tokens SET used=1 WHERE token_hash=? AND used=0 AND expires_at > ?",
      )
        .bind(tokenHash, new Date().toISOString())
        .run();
      if ((consumed.meta?.changes ?? 0) !== 1) {
        throw new ApiError("AUTHORIZATION_INVALID", "Authorization already used or expired.");
      }
      method = "POST";
      targetUrl = action.target_url;
      requestBody = new URLSearchParams(fields).toString();
    }

    // Destination security: re-canonicalize + robots for the resolved target.
    const canonical = canonicalize(targetUrl, config.allowSingleLabelHosts);
    if (canonical.error || !canonical.url) {
      throw new ApiError("INVALID_INPUT", "Resolved action target is invalid.");
    }
    const target = canonical.url;
    const robots = await fetchRobots(target.origin, {
      config: { robotsPolicy: config.robotsPolicy },
      path: `${target.pathname}${target.search}`,
    });
    if (!robots.allowed) {
      throw new ApiError(
        robots.status === "unreachable" ? "ROBOTS_UNREACHABLE" : "ROBOTS_DISALLOWED",
        "robots.txt blocks the resolved target.",
      );
    }

    const fetchOptions: Parameters<typeof fetchPage>[1] = { method };
    if (requestBody !== undefined) fetchOptions.body = requestBody;
    const fetched = await fetchPage(target.toString(), fetchOptions);
    if (!fetched.ok) {
      const map: Record<string, ApiError["code"]> = {
        INVALID_INPUT: "INVALID_INPUT",
        UNSUPPORTED_CONTENT_TYPE: "UNSUPPORTED_CONTENT_TYPE",
        UPSTREAM_FAILURE: "UPSTREAM_FAILURE",
        TIMEOUT: "TIMEOUT",
        RESOURCE_LIMIT_EXCEEDED: "RESOURCE_LIMIT_EXCEEDED",
      };
      throw new ApiError(
        map[fetched.code] ?? "UPSTREAM_FAILURE",
        `Act fetch failed: ${fetched.code}`,
      );
    }

    const outputs = processDocument(fetched.body, fetched.finalUrl, fetched.encodingDeclared);
    const now = Date.now();
    const expiresAt = new Date(now + config.snapshotTtlSeconds * 1000).toISOString();
    const newSnapshot: Snapshot = {
      id: crypto.randomUUID(),
      owner_hash: ownerHash,
      source_url: fetched.finalUrl,
      fetched_at: new Date(now).toISOString(),
      expires_at: expiresAt,
      markdown: outputs.markdown,
      metadata: outputs.metadata,
      actions: outputs.actions,
      limitations: outputs.limitations,
      truncated: outputs.truncated,
    };
    await insertSnapshot(env.DB, {
      snapshot: newSnapshot,
      contentHtml: outputs.contentHtml,
      ttlSeconds: config.snapshotTtlSeconds,
    });
    const snapshotToken = await mintSnapshotToken(env.SERVER_SECRET, {
      id: newSnapshot.id,
      owner: ownerHash,
      exp: expiresAt,
    });

    return c.json({ snapshot: newSnapshot, snapshot_token: snapshotToken });
  };
}
