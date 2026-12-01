/**
 * Responsibility: Hono app + middleware. /v1/* requires auth (request-id -> auth -> routes);
 * /health stays public. Handlers are registered directly so every handler receives full
 * Hono context (Bindings + Variables such as principal_hash).
 */
import { Hono } from "hono";
import { auth } from "./middleware/auth";
import { actHandler } from "./routes/act";
import { capabilitiesHandler } from "./routes/capabilities";
import { extractHandler } from "./routes/extract";
import { openHandler } from "./routes/open";
import type { AppEnv } from "./types";

const app = new Hono<AppEnv>();

// Auth guards every /v1/* route; registered before the routes so it runs first.
app.use("/v1/*", auth);

app.get("/v1/capabilities", capabilitiesHandler);
app.post("/v1/open", openHandler);
app.post("/v1/act", actHandler);
app.post("/v1/extract", extractHandler);
app.get("/health", (c) => c.json({ status: "ok", version: "1.0.0" }));

export { app };
