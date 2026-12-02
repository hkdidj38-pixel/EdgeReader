/**
 * Responsibility: Hono app construction + middleware only (request-id → size-limit →
 * rate-limit → logging → error handler → auth → routes). No business logic. Auth guards every /v1/* route;
 * /health stays public.
 */
import { type Context, Hono } from "hono";
import { type Env, loadConfig } from "./config";
import { ApiError, errorResponse } from "./core/errors";
import { createMCPHandler } from "./mcp/server";
import { authMiddleware } from "./middleware/auth";
import { actRoute } from "./routes/act";
import { authorizeRoute } from "./routes/authorize";
import { capabilitiesRoute } from "./routes/capabilities";
import { extractRoute } from "./routes/extract";
import { openRoute } from "./routes/open";
import { createRateLimiter, DEFAULT_RATE_LIMIT } from "./security/rate-limit";

const MAX_BODY_BYTES = 4 * 1024 * 1024;

function logRequest(
  c: Context,
  start: number,
  status: number,
  code?: string,
  upstreamHost?: string,
  hopCount?: number,
  ssrfDecision?: string,
) {
  const requestId = (c.get("requestId" as never) as string | undefined) ?? "req_unknown";
  const route = c.req.path;
  const elapsedMs = Date.now() - start;
  console.log(
    JSON.stringify({
      request_id: requestId,
      route,
      status,
      code,
      elapsed_ms: elapsedMs,
      ...(upstreamHost ? { upstream_host: upstreamHost } : {}),
      ...(hopCount !== undefined ? { hop_count: hopCount } : {}),
      ...(ssrfDecision ? { ssrf_decision: ssrfDecision } : {}),
    }),
  );
}

export function createApp(env: Env): Hono {
  const app = new Hono();
  const rateLimiter = createRateLimiter(DEFAULT_RATE_LIMIT);

  app.use("*", async (c, next) => {
    c.set("requestId" as never, `req_${crypto.randomUUID()}` as never);
    await next();
  });

  app.use("*", async (c, next) => {
    const rawLen = c.req.header("content-length");
    if (rawLen !== undefined) {
      if (!/^\d+$/.test(rawLen)) {
        throw new ApiError("INVALID_INPUT", "Invalid content-length header.");
      }
      const len = Number(rawLen);
      if (len > MAX_BODY_BYTES) {
        throw new ApiError("RESOURCE_LIMIT_EXCEEDED", "Request body too large.");
      }
    }
    await next();
  });

  app.use("/v1/*", async (c, next) => {
    const key = (c.get("ownerHash" as never) as string | undefined) ?? "anon";
    const ip = c.req.header("cf-connecting-ip") ?? c.req.header("x-forwarded-for") ?? "unknown";
    const host = new URL(c.req.url).hostname;
    const decision = rateLimiter.check(key, ip, host);
    if (!decision.allowed) {
      c.header("Retry-After", String(decision.retryAfterSec));
      c.header("X-RateLimit-Limit", "1");
      c.header("X-RateLimit-Remaining", "0");
      c.header(
        "X-RateLimit-Reset",
        String(Math.ceil((Date.now() + decision.retryAfterSec * 1000) / 1000)),
      );
      throw new ApiError("RATE_LIMITED", "Rate limit exceeded.");
    }
    if (!rateLimiter.acquire()) {
      throw new ApiError("RATE_LIMITED", "Concurrency limit exceeded.");
    }
    try {
      await next();
    } finally {
      rateLimiter.release();
    }
  });

  // Structured logging middleware (after rate limit, before error handler)
  app.use("/v1/*", async (c, next) => {
    const start = Date.now();
    try {
      await next();
      const res = c.res;
      logRequest(c, start, res.status);
    } catch (err) {
      const errCode = err instanceof ApiError ? err.code : "UPSTREAM_FAILURE";
      const status = err instanceof ApiError ? err.status : 500;
      logRequest(c, start, status, errCode);
      throw err;
    }
  });

  app.onError((err, c) => errorResponse(err, c));

  // Auth guards every /v1/* route; registered before the routes so it runs first.
  app.use("/v1/*", authMiddleware(env));

  // MCP endpoint — full middleware chain (request-id → size-limit → rate-limit → logging → auth)
  // Auth middleware also guards /mcp* routes
  app.use("/mcp*", authMiddleware(env));

  app.get("/health", (c) => c.json({ status: "ok", version: "1.0.0" }));
  app.get("/v1/capabilities", capabilitiesRoute(env));

  app.post("/v1/open", openRoute(env));
  app.post("/v1/act", actRoute(env));
  app.post("/v1/extract", extractRoute(env));

  if (loadConfig(env).postForms === "authorized_only") {
    app.post("/v1/authorize", authorizeRoute(env));
  }

  // MCP handler receives ownerHash from Hono context set by authMiddleware
  const mcpHandler = createMCPHandler(env);
  const handleMcp = (c: Context) => mcpHandler(c.req.raw, c.get("ownerHash") as string);
  app.all("/mcp", handleMcp);
  app.all("/mcp/*", handleMcp);

  return app;
}
