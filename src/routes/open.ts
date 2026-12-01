/**
 * Responsibility: POST /v1/open — thin REST handler: derives the principal from verified
 * middleware context, validates the request, and delegates to the shared pipeline service
 * (core/pipeline.ts). No fetch, no parse, no SQL here. Maps the §9 taxonomy to HTTP statuses.
 */
import type { Handler } from "hono";
import { parseConfig } from "../config";
import { runOpenPipeline } from "../core/pipeline";
import { errorBody, statusFor } from "../routes/errors";
import { OpenRequestSchema } from "../schemas/open";
import type { AppEnv } from "../types";

export const openHandler: Handler<AppEnv> = async (c) => {
  // 1. Defense in depth: the auth middleware must have derived the principal hash. A handler
  //    reached without it (misconfiguration) fails closed instead of writing unowned snapshots.
  const principalHash = c.get("principal_hash");
  if (principalHash === undefined || principalHash === "") {
    return c.json(errorBody("ACCESS_DENIED", "Authentication required."), 403);
  }

  // 2. Validate the body against the §13 schema.
  let rawBody: unknown = null;
  try {
    rawBody = await c.req.json();
  } catch {
    rawBody = null;
  }
  const parsedBody = OpenRequestSchema.safeParse(rawBody);
  if (!parsedBody.success) {
    return c.json(errorBody("INVALID_INPUT", "Body must be { url: string }."), 400);
  }

  // 3. Deployment config; parseConfig throws (fail closed) when SERVER_SECRET is missing.
  const config = parseConfig(c.env as unknown as Record<string, string | undefined>);

  // 4. The shared pipeline: validate -> egress -> SSRF -> fetch (robots per authority) ->
  //    parse -> action map -> readability -> markdown -> metadata -> signed snapshot.
  const result = await runOpenPipeline(
    {
      config,
      db: c.env.DB as D1Database,
      principalHash,
      ...(c.env.fetchFn !== undefined ? { fetchFn: c.env.fetchFn } : {}),
      ...(c.env.ssrfFn !== undefined ? { ssrfFn: c.env.ssrfFn } : {}),
      ...(c.env.robotsCache !== undefined ? { robotsCache: c.env.robotsCache } : {}),
    },
    parsedBody.data.url,
  );

  if ("error" in result) {
    if (result.error.code === "RATE_LIMITED") {
      const retryAfter = result.error.details?.["retry_after_seconds"];
      c.header("Retry-After", String(typeof retryAfter === "number" ? retryAfter : 60));
    }
    return c.json(
      errorBody(result.error.code, result.error.message, result.error.details),
      statusFor(result.error.code),
    );
  }

  // 5. Response: snapshot + snapshot_token + capabilities_url.
  return c.json(
    {
      snapshot: result.snapshot,
      snapshot_token: result.snapshot_token,
      capabilities_url: "/v1/capabilities",
    },
    200,
  );
};
