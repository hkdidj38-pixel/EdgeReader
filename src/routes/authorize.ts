/**
 * Responsibility: POST /v1/authorize — mint a single-use HMAC-bound POST authorization token
 * (AGENT.md §8.5). Registered only when POST_FORMS=authorized_only; otherwise responds 404.
 * Binds snapshot_id + action_ref + target_origin + method POST + canonical fields hash +
 * principal + nonce + 5-minute expiry; stores only the token hash; the raw token is returned
 * exactly once and never logged. Ownership rests on the owner_hash filter (the §13 authorize
 * contract carries no snapshot_token); the minted token is itself principal-bound.
 */
import type { Handler } from "hono";
import { parseConfig } from "../config";
import { errorBody } from "../routes/errors";
import { AuthorizeRequestSchema } from "../schemas/authorize";
import { mintAuthorizationToken } from "../security/authorization";
import { getSnapshotByIdForOwner } from "../storage/snapshots";
import type { AppEnv } from "../types";

export const authorizeHandler: Handler<AppEnv> = async (c) => {
  const principalHash = c.get("principal_hash");
  if (principalHash === undefined || principalHash === "") {
    return c.json(errorBody("ACCESS_DENIED", "Authentication required."), 403);
  }

  let rawBody: unknown = null;
  try {
    rawBody = await c.req.json();
  } catch {
    rawBody = null;
  }
  const parsedBody = AuthorizeRequestSchema.safeParse(rawBody);
  if (!parsedBody.success) {
    return c.json(
      errorBody(
        "INVALID_INPUT",
        "Body must be { snapshot_id, action_ref, fields: Record<string,string> }.",
      ),
      400,
    );
  }

  const config = parseConfig(c.env as unknown as Record<string, string | undefined>);
  const db = c.env.DB as D1Database;

  // Ownership gate: owner-scoped read (missing/expired/foreign all collapse to 404).
  const snapshot = await getSnapshotByIdForOwner(db, parsedBody.data.snapshot_id, principalHash);
  if (snapshot === null) {
    return c.json(errorBody("SNAPSHOT_NOT_FOUND", "Snapshot not found or expired."), 404);
  }

  // Resolve the action strictly against stored references.
  const action = snapshot.actions.find((a) => a.ref === parsedBody.data.action_ref);
  if (action === undefined) {
    return c.json(errorBody("INVALID_ACTION_REFERENCE", "Unknown action reference."), 404);
  }
  if (action.method !== "POST") {
    return c.json(errorBody("INVALID_INPUT", "Authorization tokens bind POST actions only."), 400);
  }
  if (action.risk === "sensitive_denied") {
    return c.json(errorBody("SENSITIVE_FORM_DENIED", "This action matches a deny category."), 403);
  }

  const minted = await mintAuthorizationToken({
    serverSecret: config.serverSecret,
    snapshotId: parsedBody.data.snapshot_id,
    actionRef: action.ref,
    targetOrigin: action.target_origin,
    fields: parsedBody.data.fields,
    principalHash,
    db,
  });

  return c.json(
    {
      authorization_token: minted.token,
      expires_at: minted.expires_at,
      snapshot_id: parsedBody.data.snapshot_id,
      action_ref: action.ref,
      method: "POST",
    },
    200,
  );
};
