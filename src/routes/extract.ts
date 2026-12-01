/**
 * Responsibility: POST /v1/extract — CSS-selector extraction from a stored snapshot.
 * Priority 3+ implements the body; the signature already receives full context so
 * principal_hash, DB, and config are available then. Stub intentionally returns { ok: true }.
 */
import type { Handler } from "hono";
import type { AppEnv } from "../types";

export const extractHandler: Handler<AppEnv> = async (_c) => {
  return new Response(JSON.stringify({ ok: true }), {
    headers: { "content-type": "application/json" },
  });
};
