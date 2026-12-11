/**
 * Responsibility: Worker entry (legacy Cloudflare deployment, preserved until
 * owner-approved decommissioning). Builds the Hono app per request with the
 * request's env and exposes a scheduled handler that lazily purges expired
 * snapshots. MCP is mounted via app.ts. The Apify Node.js runtime has its own
 * entry (apify/src/main.ts) and never imports this module.
 */
import { createApp } from "./app";
import { type Env, resolveSnapshotStore } from "./config";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return createApp(env).fetch(request, env, ctx);
  },
  async scheduled(_event: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    await resolveSnapshotStore(env).deleteExpired();
  },
};
