/**
 * Responsibility: construct the Hono app and mount middleware + routes only.
 * No business logic. Phase 0 mounts /health only; request-id, auth, rate-limit,
 * and error middleware are added in their specified phases (AGENT.md §6, §7).
 */
import { Hono } from "hono";
import { healthRoute } from "./routes/health";

export function createApp(): Hono {
  const app = new Hono();
  app.route("/health", healthRoute);
  return app;
}
