/**
 * Responsibility: Hono app construction + middleware only (request-id → size-limit →
 * error handler → auth → routes). No business logic. Auth guards every /v1/* route;
 * /health stays public.
 */
import { Hono } from "hono";
import { type Env, loadConfig } from "./config";
import { ApiError, toApiErrorBody } from "./core/errors";
import { authMiddleware } from "./middleware/auth";
import { actRoute } from "./routes/act";
import { authorizeRoute } from "./routes/authorize";
import { capabilitiesRoute } from "./routes/capabilities";
import { extractRoute } from "./routes/extract";
import { openRoute } from "./routes/open";

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const BODY_METHODS = new Set(["POST", "PUT", "PATCH"]);

export function createApp(env: Env): Hono {
  const app = new Hono();

  app.use("*", async (c, next) => {
    c.set("requestId" as never, `req_${crypto.randomUUID()}` as never);
    await next();
  });

  app.use("*", async (c, next) => {
    // Body-carrying methods must declare a valid numeric content-length; otherwise the
    // size limit can be bypassed by omitting or corrupting the header.
    if (BODY_METHODS.has(c.req.method.toUpperCase())) {
      const rawLen = c.req.header("content-length");
      if (rawLen === undefined || !/^\d+$/.test(rawLen)) {
        throw new ApiError("INVALID_INPUT", "Missing or invalid content-length header.");
      }
      const len = Number(rawLen);
      if (len > MAX_BODY_BYTES) {
        throw new ApiError("RESOURCE_LIMIT_EXCEEDED", "Request body too large.");
      }
    }
    await next();
  });

  app.onError((err, c) => {
    const requestId = (c.get("requestId" as never) as string | undefined) ?? "req_unknown";
    if (err instanceof ApiError) {
      return c.json(toApiErrorBody(err, requestId), err.status as never);
    }
    console.error(
      JSON.stringify({ request_id: requestId, code: "INTERNAL", message: "internal error" }),
    );
    return c.json(
      {
        error: {
          code: "UPSTREAM_FAILURE",
          message: "Internal error",
          request_id: requestId,
          retryable: false,
        },
      },
      500 as never,
    );
  });

  // Auth guards every /v1/* route; registered before the routes so it runs first.
  app.use("/v1/*", authMiddleware(env));

  app.get("/health", (c) => c.json({ status: "ok", version: "1.0.0" }));
  app.get("/v1/capabilities", capabilitiesRoute(env));

  app.post("/v1/open", openRoute(env));
  app.post("/v1/act", actRoute(env));
  app.post("/v1/extract", extractRoute(env));

  if (loadConfig(env).postForms === "authorized_only") {
    app.post("/v1/authorize", authorizeRoute(env));
  }

  return app;
}
