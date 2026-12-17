/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Responsibility: POST /v1/extract — verify snapshot token + ownership + expiry, then run
 * bounded CSS-selector extraction over the stored untrusted content.
 */
import type { Context } from "hono";
import { type Env, resolveSnapshotStore } from "../config";
import { ApiError, validateBody } from "../core/errors";
import { extractSelectors } from "../core/extractor";
import { parseHtml } from "../core/parser";
import { readJson } from "../core/request-body";
import { ExtractRequestSchema } from "../schemas/extract";
import { resolveSnapshotRow } from "../storage/snapshot-access";

export function extractRoute(env: Env) {
  return async (c: Context): Promise<Response> => {
    const body = validateBody(ExtractRequestSchema, await readJson(c));
    const ownerHash = c.get("ownerHash" as never) as string;

    const row = await resolveSnapshotRow(
      resolveSnapshotStore(env),
      env.SERVER_SECRET,
      body.snapshot_id,
      body.snapshot_token,
      ownerHash,
    );
    if (!row) throw new ApiError("SNAPSHOT_NOT_FOUND", "Snapshot not found.");

    // Bounded parse (depth/element caps) even for stored content: snapshots
    // only enter storage through the same bounded path, but extraction must
    // never depend on that invariant alone.
    const parsed = parseHtml(row.content_html);
    if ("error" in parsed) {
      throw new ApiError(
        parsed.error.code === "RESOURCE_LIMIT_EXCEEDED"
          ? "RESOURCE_LIMIT_EXCEEDED"
          : "UPSTREAM_FAILURE",
        "Stored content too complex.",
      );
    }
    const result = extractSelectors(parsed.root, body.selectors, body.max_results ?? 100);
    return c.json(result);
  };
}
