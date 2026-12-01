/**
 * Responsibility: POST /v1/act — execute a snapshot-scoped action (AGENT.md §8.5).
 * Priority 2b implements the body; the signature already receives full context so
 * principal_hash, DB, and config are available then. Stub intentionally returns { ok: true }.
 */
import type { Handler } from "hono";
import type { AppEnv } from "../types";

export const actHandler: Handler<AppEnv> = async (_c) => {
  return new Response(JSON.stringify({ ok: true }), {
    headers: { "content-type": "application/json" },
  });
};
