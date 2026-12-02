/**
 * Responsibility: Hono app construction + middleware only (request-id → size-limit → error
 * handler → routes). No business logic. Auth is applied per protected route.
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

export function createApp(env: Env): Hono {
  const app = new Hono();

  app.use("*", async (c, next) => {
    c.set("requestId" as never, crypto.randomUUID() as never);
    await next();
  });

  app.use("*", async (c, next) => {
    const len = Number(c.req.header("content-length") ?? "0");
    if (Number.isFinite(len) && len > MAX_BODY_BYTES) {
      throw new ApiError("RESOURCE_LIMIT_EXCEEDED", "Request body too large.");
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

  app.get("/health", (c) => c.json({ status: "ok", version: "1.0.0" }));
  app.get("/v1/capabilities", capabilitiesRoute(env));

  const auth = authMiddleware(env);
  app.post("/v1/open", auth, openRoute(env));
  app.post("/v1/act", auth, actRoute(env));
  app.post("/v1/extract", auth, extractRoute(env));

  if (loadConfig(env).postForms === "authorized_only") {
    app.post("/v1/authorize", auth, authorizeRoute(env));
  }

  return app;
}
