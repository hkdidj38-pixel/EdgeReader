/**
 * Responsibility: POST /v1/extract — verify snapshot token + ownership + expiry, then run
 * bounded CSS-selector extraction over the stored sanitized content.
 */
import * as cheerio from "cheerio/slim";
import type { Context } from "hono";
import { type Env, resolveSnapshotStore } from "../config";
import { ApiError, validateBody } from "../core/errors";
import { extractSelectors } from "../core/extractor";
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

    const $ = cheerio.load(row.content_html);
    const result = extractSelectors($, body.selectors, body.max_results ?? 100);
    return c.json(result);
  };
}
