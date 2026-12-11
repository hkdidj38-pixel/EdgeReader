/**
 * Responsibility: POST /v1/act — resolve a snapshot-scoped action ref (never a client URL),
 * verify snapshot token + ownership + expiry, enforce POST authorization, apply destination
 * security + robots, execute only the supported operation, and return a new snapshot.
 */
import type { Context } from "hono";
import { type Env, loadConfig, resolveSnapshotStore } from "../config";
import { ApiError, validateBody } from "../core/errors";
import { fetchPage } from "../core/fetcher";
import { persistSignedSnapshot, processDocument, transportDepsFromEnv } from "../core/pipeline";
import { readJson } from "../core/request-body";
import { canonicalize } from "../core/url-policy";
import { ActRequestSchema } from "../schemas/act";
import { hashFields, sha256Hex, verifyAuthorization } from "../security/authorization";
import { createDestinationPolicy } from "../security/destination-policy";
import { resolveSnapshotRow } from "../storage/snapshot-access";
import { rowToSnapshot } from "../storage/store";
import type { ActionRef } from "../types/index";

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

    const store = resolveSnapshotStore(env);
    const row = await resolveSnapshotRow(
      store,
      env.SERVER_SECRET,
      body.snapshot_id,
      body.snapshot_token,
      ownerHash,
    );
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
      const fieldsHash = await hashFields(fields);
      const nowIso = new Date().toISOString();
      // Atomic validation + consumption: all bindings checked in WHERE, only consumed if all match.
      const consumed = await store.consumeAuthorizationToken({
        tokenHash,
        nowIso,
        snapshotId: body.snapshot_id,
        actionRef: action.ref,
        targetOrigin: action.target_origin,
        fieldsHash,
        principalHash: ownerHash,
      });
      if (!consumed) {
        throw new ApiError(
          "AUTHORIZATION_INVALID",
          "Authorization binding mismatch or already used.",
        );
      }
      method = "POST";
      targetUrl = action.target_url;
      requestBody = new URLSearchParams(fields).toString();
    }

    // Destination security: re-canonicalize here; the shared destination policy
    // (robots) is evaluated by the fetcher before the initial request and every
    // redirect destination. Same policy path as /v1/open and MCP edge_act.
    const canonical = canonicalize(targetUrl, config.allowSingleLabelHosts);
    if (canonical.error || !canonical.url) {
      throw new ApiError("INVALID_INPUT", "Resolved action target is invalid.");
    }
    const target = canonical.url;

    const envDeps = transportDepsFromEnv(env);
    const fetchOptions: Parameters<typeof fetchPage>[1] = {
      method,
      ...(envDeps.transportFn ? { transportFn: envDeps.transportFn } : {}),
      ...(envDeps.decodeBody ? { decodeBody: envDeps.decodeBody } : {}),
      ...(envDeps.fetchLimits ? { limits: envDeps.fetchLimits } : {}),
      destinationPolicy: createDestinationPolicy(
        { robotsPolicy: config.robotsPolicy },
        {
          ...(envDeps.transportFn ? { transportFn: envDeps.transportFn } : {}),
          ...(envDeps.decodeBody ? { decodeBody: envDeps.decodeBody } : {}),
        },
      ),
    };
    if (requestBody !== undefined) fetchOptions.body = requestBody;
    const fetched = await fetchPage(target.toString(), fetchOptions);
    if (!fetched.ok) {
      const map: Record<string, ApiError["code"]> = {
        INVALID_INPUT: "INVALID_INPUT",
        UNSUPPORTED_CONTENT_TYPE: "UNSUPPORTED_CONTENT_TYPE",
        UPSTREAM_FAILURE: "UPSTREAM_FAILURE",
        TIMEOUT: "TIMEOUT",
        RESOURCE_LIMIT_EXCEEDED: "RESOURCE_LIMIT_EXCEEDED",
        ROBOTS_DISALLOWED: "ROBOTS_DISALLOWED",
        ROBOTS_UNREACHABLE: "ROBOTS_UNREACHABLE",
      };
      throw new ApiError(
        map[fetched.code] ?? "UPSTREAM_FAILURE",
        `Act fetch failed: ${fetched.code}`,
      );
    }

    const fetchedAt = new Date().toISOString();
    const outputs = processDocument(
      fetched.body,
      fetched.finalUrl,
      fetched.encodingDeclared,
      fetchedAt,
    );
    const { snapshot: newSnapshot, snapshotToken } = await persistSignedSnapshot({
      env,
      config,
      outputs,
      finalUrl: fetched.finalUrl,
      ownerHash,
    });

    return c.json({ snapshot: newSnapshot, snapshot_token: snapshotToken });
  };
}
