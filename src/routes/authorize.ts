/**
 * Responsibility: POST /v1/authorize — mint a single-use, HMAC-bound POST authorization.
 * Registered only when POST_FORMS=authorized_only; otherwise the route is not mounted.
 */
import type { Context } from "hono";
import type { Env } from "../config";
import { ApiError, validateBody } from "../core/errors";
import { readJson } from "../core/request-body";
import { AuthorizeRequestSchema } from "../schemas/authorize";
import {
  AUTHORIZATION_TTL_MS,
  type AuthorizationPayload,
  hashFields,
  mintAuthorization,
} from "../security/authorization";
import { getSnapshotRow, rowToSnapshot } from "../storage/snapshots";

export function authorizeRoute(env: Env) {
  return async (c: Context): Promise<Response> => {
    const body = validateBody(AuthorizeRequestSchema, await readJson(c));
    const ownerHash = c.get("ownerHash" as never) as string;

    const row = await getSnapshotRow(env.DB, body.snapshot_id, ownerHash);
    if (!row) throw new ApiError("SNAPSHOT_NOT_FOUND", "Snapshot not found.");
    const snapshot = rowToSnapshot(row);
    const action = snapshot.actions.find((a) => a.ref === body.action_ref);
    if (!action) throw new ApiError("INVALID_ACTION_REFERENCE", "Unknown action reference.");
    if (action.kind !== "post_form" || action.method !== "POST") {
      throw new ApiError("UNSUPPORTED_CAPABILITY", "Only POST forms can be authorized.");
    }
    if (action.risk === "sensitive_denied" || action.cross_origin) {
      throw new ApiError("SENSITIVE_FORM_DENIED", "This POST is denied by policy.");
    }

    const fieldsHash = await hashFields(body.fields);
    const expiresAt = new Date(Date.now() + AUTHORIZATION_TTL_MS).toISOString();
    const payload: AuthorizationPayload = {
      snapshot_id: body.snapshot_id,
      action_ref: action.ref,
      target_origin: action.target_origin,
      method: "POST",
      fields_hash: fieldsHash,
      principal_hash: ownerHash,
      nonce: crypto.randomUUID(),
      expires_at: expiresAt,
    };
    const minted = await mintAuthorization(env.SERVER_SECRET, payload);

    await env.DB.prepare(
      `INSERT INTO authorization_tokens
        (token_hash, snapshot_id, action_ref, target_origin, method, fields_hash, principal_hash, expires_at, used)
       VALUES (?,?,?,?,?,?,?,?,0)`,
    )
      .bind(
        minted.tokenHash,
        payload.snapshot_id,
        payload.action_ref,
        payload.target_origin,
        payload.method,
        payload.fields_hash,
        payload.principal_hash,
        payload.expires_at,
      )
      .run();

    return c.json({ authorization_token: minted.token, expires_at: expiresAt });
  };
}
