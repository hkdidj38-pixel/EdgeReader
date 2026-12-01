/**
 * Responsibility: POST /v1/extract — thin REST handler: derives the principal from verified
 * middleware context, validates the request, loads the snapshot with ownership + snapshot-token
 * verification, and runs CSS selector extraction over the stored HTML mirror. The page is never
 * refetched; results are bounded by core/extractor.ts caps.
 */
import type { Handler } from "hono";
import { parseConfig } from "../config";
import { extractSelectors } from "../core/extractor";
import { errorBody, statusFor } from "../routes/errors";
import { getSnapshotForRequest } from "../routes/snapshot-request";
import { ExtractRequestSchema } from "../schemas/extract";
import type { AppEnv } from "../types";

export const extractHandler: Handler<AppEnv> = async (c) => {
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
  const parsedBody = ExtractRequestSchema.safeParse(rawBody);
  if (!parsedBody.success) {
    return c.json(
      errorBody(
        "INVALID_INPUT",
        "Body must be { snapshot_id, snapshot_token, selectors: string[1..20], max_results?, cursor? }.",
      ),
      400,
    );
  }

  const config = parseConfig(c.env as unknown as Record<string, string | undefined>);
  const db = c.env.DB as D1Database;

  // Ownership (owner_hash filter) + snapshot-token verification in one step.
  const loaded = await getSnapshotForRequest(
    db,
    parsedBody.data.snapshot_id,
    principalHash,
    config.serverSecret,
    parsedBody.data.snapshot_token,
  );
  if ("failure" in loaded) {
    return c.json(
      errorBody(loaded.failure.code, loaded.failure.message),
      statusFor(loaded.failure.code),
    );
  }

  // Extraction over the stored mirror: bounded selectors, matches, and pagination.
  const result = extractSelectors(loaded.html, parsedBody.data.selectors, {
    ...(parsedBody.data.max_results !== undefined
      ? { maxResults: parsedBody.data.max_results }
      : {}),
    ...(parsedBody.data.cursor !== undefined ? { cursor: parsedBody.data.cursor } : {}),
  });
  if ("error" in result) {
    return c.json(errorBody(result.error.code, result.error.message), statusFor(result.error.code));
  }

  return c.json(
    {
      snapshot_id: parsedBody.data.snapshot_id,
      results: result.results,
      next_cursor: result.next_cursor,
      truncated: result.truncated,
    },
    200,
  );
};
