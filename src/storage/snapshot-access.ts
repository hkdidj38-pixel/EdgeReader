/**
 * Responsibility: Resolve a client-supplied snapshot reference (id + signed token) to an
 * owner-checked snapshot row, or null. Combines the snapshot-token binding check with the
 * owner-scoped read; callers map null to SNAPSHOT_NOT_FOUND.
 */

import { verifySnapshotAccess } from "../security/authorization";
import { getSnapshotRow, type SnapshotRow } from "./snapshots";

export async function resolveSnapshotRow(
  db: D1Database,
  serverSecret: string,
  snapshotId: string,
  snapshotToken: string,
  ownerHash: string,
): Promise<SnapshotRow | null> {
  const access = await verifySnapshotAccess(snapshotToken, serverSecret, snapshotId, ownerHash);
  if (!access) return null;
  return getSnapshotRow(db, snapshotId, ownerHash);
}
