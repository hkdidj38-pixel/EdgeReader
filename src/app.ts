/**
 * Responsibility: Hono app + middleware. /v1/* requires auth (request-id -> auth -> routes);
 * /health stays public. POST /v1/authorize responds 404 unless POST_FORMS=authorized_only
 * (AGENT.md Phase 4). Handlers are registered directly so every handler receives full Hono
 * context (Bindings + Variables such as principal_hash).
 */
import { Hono } from "hono";
import { parseConfig } from "./config";
import { auth } from "./middleware/auth";
import { actHandler } from "./routes/act";
import { authorizeHandler } from "./routes/authorize";
import { capabilitiesHandler } from "./routes/capabilities";
import { extractHandler } from "./routes/extract";
import { openHandler } from "./routes/open";
import { openApiHandler } from "./routes/openapi";
import { rateLimit } from "./security/rate-limit";
import type { AppEnv } from "./types";

const app = new Hono<AppEnv>();

// Auth guards every /v1/* route; rate limiting runs after auth (principal-derived) and before
// the routes. Order per AGENT.md §7: request-id -> auth -> rate-limit -> error handler.
app.use("/v1/*", auth);
app.use("/v1/*", rateLimit);

app.get("/v1/capabilities", capabilitiesHandler);
app.post("/v1/open", openHandler);
app.post("/v1/act", actHandler);
app.post("/v1/extract", extractHandler);
// POST /v1/authorize exists only when the deployment enables authorized POST forms; a disabled
// deployment answers 404 like any other unregistered route (AGENT.md Phase 4).
app.post("/v1/authorize", (c, next) => {
  const config = parseConfig(c.env as unknown as Record<string, string | undefined>);
  if (config.postForms !== "authorized_only") {
    return c.json(
      {
        error: {
          code: "NOT_FOUND",
          message: "/v1/authorize is not enabled on this deployment (POST_FORMS=disabled).",
          request_id: `req_${crypto.randomUUID()}`,
          retryable: false,
        },
      },
      404,
    );
  }
  return authorizeHandler(c, next);
});
// Documentation routes are public (no page content, no untrusted data).
app.get("/openapi.json", openApiHandler);
app.get("/health", (c) => c.json({ status: "ok", version: "1.0.0" }));

export { app };
