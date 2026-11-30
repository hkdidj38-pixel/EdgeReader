/**
 * Responsibility: Hono app + middleware.
 */
import { Hono } from "hono";
import { actHandler } from "./routes/act";
import { capabilitiesHandler } from "./routes/capabilities";
import { extractHandler } from "./routes/extract";
import { openHandler } from "./routes/open";

const app = new Hono();
app.get("/v1/capabilities", (_c) => capabilitiesHandler());
app.post("/v1/open", (_c) => openHandler());
app.post("/v1/act", (_c) => actHandler());
app.post("/v1/extract", (_c) => extractHandler());
app.get("/health", (c) => c.json({ status: "ok", version: "1.0.0" }));

export { app };
