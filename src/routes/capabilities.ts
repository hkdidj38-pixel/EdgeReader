/**
 * Responsibility: GET /v1/capabilities — the formal capability contract (AGENT.md §10).
 * The full contract (§10 verbatim) lands with the Phase 3 capabilities work; this stub keeps
 * the minimal body. The signature already receives full context.
 */
import type { Handler } from "hono";
import type { AppEnv } from "../types";

export const capabilitiesHandler: Handler<AppEnv> = async (c) => {
  return c.json({
    version: "1.0.0",
    capabilities: { javascript_execution: false, post_forms: "disabled" },
  });
};
