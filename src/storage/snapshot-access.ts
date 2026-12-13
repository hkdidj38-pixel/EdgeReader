/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Responsibility: Snapshot/action access resolution shared by REST and MCP —
 * owner-checked snapshot rows (id + signed token), single canonical POST
 * authorization mint+persist, and single canonical atomic POST token consume
 * (HMAC verify -> hash -> one conditional store UPDATE over all bindings).
 * Operates on the SnapshotStore port used by the Node.js runtime. Callers map null rows to
 * SNAPSHOT_NOT_FOUND and let AUTHORIZATION_INVALID propagate.
 */

import { ApiError } from "../core/errors";
import {
  type AuthorizationPayload,
  hashFields,
  type MintedAuthorization,
  mintAuthorization,
  sha256Hex,
  verifyAuthorization,
  verifySnapshotAccess,
} from "../security/authorization";
import type { ActionRef } from "../types/index";
import type { SnapshotRow, SnapshotStore } from "./store";

export async function resolveSnapshotRow(
  store: SnapshotStore,
  serverSecret: string,
  snapshotId: string,
  snapshotToken: string,
  ownerHash: string,
): Promise<SnapshotRow | null> {
  const access = await verifySnapshotAccess(snapshotToken, serverSecret, snapshotId, ownerHash);
  if (!access) return null;
  return store.getSnapshotRow(snapshotId, ownerHash);
}

/** Mint a POST authorization token and persist its hash (single canonical path for REST + MCP). */
export async function mintAndPersistAuthorization(
  store: SnapshotStore,
  serverSecret: string,
  payload: AuthorizationPayload,
): Promise<MintedAuthorization> {
  const minted = await mintAuthorization(serverSecret, payload);
  await store.insertAuthorizationToken({
    token_hash: minted.tokenHash,
    snapshot_id: payload.snapshot_id,
    action_ref: payload.action_ref,
    target_origin: payload.target_origin,
    method: payload.method,
    fields_hash: payload.fields_hash,
    principal_hash: payload.principal_hash,
    expires_at: payload.expires_at,
  });
  return minted;
}

/**
 * Verify + atomically consume a POST authorization token against every
 * binding (snapshot, action, origin, fields hash, principal, expiry, unused).
 * Throws AUTHORIZATION_INVALID on any mismatch; consumes nothing on failure.
 */
export async function consumeBoundAuthorization(
  store: SnapshotStore,
  serverSecret: string,
  authorizationToken: string,
  snapshotId: string,
  action: ActionRef,
  fields: Record<string, string>,
  ownerHash: string,
): Promise<void> {
  const verified = await verifyAuthorization(authorizationToken, serverSecret);
  if (!verified.valid || !verified.payload) {
    throw new ApiError("AUTHORIZATION_INVALID", "Authorization token invalid.");
  }
  // Defense in depth: the signed payload bindings themselves (not only
  // the DB row the conditional UPDATE checks) must match this request.
  const fieldsHash = await hashFields(fields);
  const p = verified.payload;
  if (
    p.snapshot_id !== snapshotId ||
    p.action_ref !== action.ref ||
    p.target_origin !== action.target_origin ||
    p.principal_hash !== ownerHash ||
    p.fields_hash !== fieldsHash
  ) {
    throw new ApiError("AUTHORIZATION_INVALID", "Authorization binding mismatch or already used.");
  }
  const consumed = await store.consumeAuthorizationToken({
    tokenHash: await sha256Hex(authorizationToken),
    nowIso: new Date().toISOString(),
    snapshotId,
    actionRef: action.ref,
    targetOrigin: action.target_origin,
    fieldsHash,
    principalHash: ownerHash,
  });
  if (!consumed) {
    throw new ApiError("AUTHORIZATION_INVALID", "Authorization binding mismatch or already used.");
  }
}
