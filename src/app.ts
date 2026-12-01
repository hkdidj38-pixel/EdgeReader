/**
 * Responsibility: Hono app + middleware (request-id -> auth -> routes). /v1/* requires auth;
 * /health stays public.
 */
import { Hono } from "hono";
import { type AuthBindings, auth } from "./middleware/auth";
import { actHandler } from "./routes/act";
import { capabilitiesHandler } from "./routes/capabilities";
import { extractHandler } from "./routes/extract";
import { openHandler } from "./routes/open";

const app = new Hono<{ Bindings: AuthBindings }>();

// Auth guards every /v1/* route; registered before the routes so it runs first.
app.use("/v1/*", auth);

app.get("/v1/capabilities", (_c) => capabilitiesHandler());
app.post("/v1/open", (_c) => openHandler());
app.post("/v1/act", (_c) => actHandler());
app.post("/v1/extract", (_c) => extractHandler());
app.get("/health", (c) => c.json({ status: "ok", version: "1.0.0" }));

export { app };
