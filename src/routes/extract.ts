/**
 * Responsibility: POST /v1/extract — verify snapshot token + ownership + expiry, then run
 * bounded CSS-selector extraction over the stored sanitized content.
 */
import * as cheerio from "cheerio/slim";
import type { Context } from "hono";
import type { Env } from "../config";
import { ApiError, readJson, validateBody } from "../core/errors";
import { extractSelectors } from "../core/extractor";
import { ExtractRequestSchema } from "../schemas/extract";
import { verifySnapshotToken } from "../security/authorization";
import { getSnapshotRow } from "../storage/snapshots";

export function extractRoute(env: Env) {
  return async (c: Context): Promise<Response> => {
    const body = validateBody(ExtractRequestSchema, await readJson(c));
    const ownerHash = c.get("ownerHash" as never) as string;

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

    const $ = cheerio.load(row.content_html);
    const result = extractSelectors($, body.selectors, body.max_results ?? 100);
    return c.json(result);
  };
}
