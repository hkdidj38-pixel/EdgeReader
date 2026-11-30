/**
 * Responsibility: GET /health — liveness probe returning { status, version } only.
 * No auth, no upstream calls, no page content.
 */
import { Hono } from "hono";

const VERSION = "1.0.0";

export const healthRoute = new Hono().get("/", (c) => c.json({ status: "ok", version: VERSION }));
