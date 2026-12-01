/**
 * Responsibility: Shared snapshot-request plumbing for /v1/extract and /v1/act: verify the
 * §13-request binding (ownership via the auth-derived principal + snapshot token) and load the
 * snapshot with its HTML mirror. New file outside the §5 tree — flagged in the PR (extracts the
 * duplicated load-and-verify sequence out of the two handlers).
 */
import { getSnapshotHtmlForOwner, getVerifiedSnapshotForOwner } from "../storage/snapshots";

export interface SnapshotRequestOk {
  snapshot: import("../types").Snapshot;
  /** Stored HTML mirror for extraction; empty when the mirror was never persisted. */
  html: string;
}

export type SnapshotRequestResult =
  | SnapshotRequestOk
  | { failure: { code: string; message: string } };

/**
 * Load a snapshot for a verified principal + snapshot token, plus its HTML mirror. Missing,
 * expired, foreign, or token-mismatched requests all fail closed without distinguishing cause
 * beyond the §9 code needed for the response.
 */
export async function getSnapshotForRequest(
  db: D1Database,
  snapshotId: string,
  principalHash: string,
  serverSecret: string,
  snapshotToken: string,
): Promise<SnapshotRequestResult> {
  const verified = await getVerifiedSnapshotForOwner(
    db,
    snapshotId,
    principalHash,
    serverSecret,
    snapshotToken,
  );
  if ("failure" in verified) {
    return { failure: verified.failure };
  }
  const html = await getSnapshotHtmlForOwner(db, snapshotId, principalHash);
  return { snapshot: verified.snapshot, html: html ?? "" };
}
