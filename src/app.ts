/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Responsibility: Hono app construction + middleware only (request-id → size-limit →
 * logging → auth (with anonymous throttle) → rate-limit → routes). No business logic.
 * Auth guards every /v1/* route; /health stays public. Rate limiting runs AFTER auth and
 * keys buckets on the authenticated principal.
 */
import { type Context, Hono } from "hono";
import { type Env, loadConfig } from "./config";
import { ApiError, errorResponse } from "./core/errors";
import { createMCPHandler } from "./mcp/server";
import { authMiddleware } from "./middleware/auth";
import {
  anonymousThrottle,
  type ClientIpResolver,
  rateLimitMiddleware,
} from "./middleware/rate-limit";
import { actRoute } from "./routes/act";
import { authorizeRoute } from "./routes/authorize";
import { capabilitiesRoute } from "./routes/capabilities";
import { extractRoute } from "./routes/extract";
import { openRoute } from "./routes/open";
import { openapiRoute } from "./routes/openapi";
import { isolateRateLimiter } from "./security/rate-limit";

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

function loggingMiddleware() {
  return async (c: Context, next: () => Promise<void>): Promise<Response | undefined> => {
    const start = Date.now();
    try {
      await next();
      logRequest(c, start, c.res.status);
      return;
    } catch (err) {
      const errCode = err instanceof ApiError ? err.code : "UPSTREAM_FAILURE";
      const status = err instanceof ApiError ? err.status : 500;
      logRequest(c, start, status, errCode);
      throw err;
    }
  };
}

export interface CreateAppOptions {
  trackTask?: <T>(task: Promise<T>) => Promise<T>;
  /** Trusted client-IP source for rate limiting (Node.js socket address). Default: shared unknown bucket. */
  clientIpResolver?: ClientIpResolver;
}

export function createApp(env: Env, options: CreateAppOptions = {}): Hono {
  const app = new Hono();
  const limiter = isolateRateLimiter();
  const ipResolver = options.clientIpResolver;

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

  // Structured request logging before auth so denials are logged too.
  app.use("/v1/*", loggingMiddleware());

  app.onError((err, c) => errorResponse(err, c));

  // Auth first: establishes the trusted principal identity. The anonymous throttle gives
  // unauthenticated requests a separate per-IP policy on the denial path.
  app.use("/v1/*", authMiddleware(env, anonymousThrottle(limiter, ipResolver)));

  // Rate limiting runs on the authenticated principal — never before auth.
  app.use("/v1/*", rateLimitMiddleware(limiter, ipResolver));

  // Root also answers the Apify Server Actor readiness probe (GET /).
  app.get("/", (c) => c.json({ status: "ok", version: "1.0.0" }));
  app.get("/health", (c) => c.json({ status: "ok", version: "1.0.0" }));
  app.get("/openapi.json", openapiRoute);
  app.get("/v1/capabilities", capabilitiesRoute(env));

  app.post("/v1/open", openRoute(env));
  app.post("/v1/act", actRoute(env));
  app.post("/v1/extract", extractRoute(env));

  if (loadConfig(env).postForms === "authorized_only") {
    app.post("/v1/authorize", authorizeRoute(env));
  }

  // MCP endpoint — auth guards /mcp* routes as well, followed by the same
  // authenticated per-key/per-IP rate limiting and concurrency cap as REST
  // (previously MCP bypassed rateLimitMiddleware entirely).
  app.use("/mcp*", authMiddleware(env, anonymousThrottle(limiter, ipResolver)));
  app.use("/mcp*", rateLimitMiddleware(limiter, ipResolver));

  const mcpHandler = createMCPHandler(env, options.trackTask);
  const handleMcp = (c: Context) => mcpHandler(c.req.raw, c.get("ownerHash") as string);
  app.all("/mcp", handleMcp);
  app.all("/mcp/*", handleMcp);

  return app;
}
