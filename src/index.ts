/**
 * Responsibility: Worker entry point — export the Hono app as the fetch handler.
 * No logic lives here; middleware and routes are mounted in app.ts.
 */
import { createApp } from "./app";

export default createApp();
