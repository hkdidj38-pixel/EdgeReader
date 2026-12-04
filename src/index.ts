/**
 * Responsibility: Worker entry. Builds the Hono app per request with the request's env and
 * exposes a scheduled handler that lazily purges expired snapshots. MCP is mounted via app.ts.
 */
import { createApp } from "./app";
import type { Env } from "./config";
import { deleteExpired } from "./storage/snapshots";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return createApp(env).fetch(request, env, ctx);
  },
  async scheduled(_event: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    await deleteExpired(env.DB);
  },
};
