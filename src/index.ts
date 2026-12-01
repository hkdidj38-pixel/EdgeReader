/**
 * Responsibility: Worker entry: the Hono app for fetch plus the scheduled sweeper that calls
 * deleteExpired (AGENT.md Phase 6 hardening). The sweeper is storage hygiene only; lazy expiry
 * on read remains the security check.
 */
import { app } from "./app";
import { deleteExpired } from "./storage/snapshots";

export default {
  fetch: app.fetch,
  async scheduled(
    _event: ScheduledController,
    env: { DB?: D1Database },
    ctx: { waitUntil: (promise: Promise<unknown>) => void },
  ): Promise<void> {
    if (env.DB !== undefined && env.DB !== null) {
      ctx.waitUntil(deleteExpired(env.DB).catch(() => undefined));
    }
  },
} as ExportedHandler<{
  DB?: D1Database;
}>;
