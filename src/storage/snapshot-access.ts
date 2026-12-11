/**
 * Responsibility: Resolve a client-supplied snapshot reference (id + signed token) to an
 * owner-checked snapshot row, or null. Combines the snapshot-token binding check with the
 * owner-scoped read; callers map null to SNAPSHOT_NOT_FOUND. Runtime-neutral: operates on
 * the SnapshotStore port (D1 on Workers, node:sqlite/Apify KV on Node.js).
 */

import { verifySnapshotAccess } from "../security/authorization";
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
