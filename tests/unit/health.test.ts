/**
 * Responsibility: Phase 0 smoke test — GET /health returns { status: "ok", version }.
 * Runs offline against the local workerd instance via SELF; no network access.
 */

import { describe, expect, it } from "vitest";
import { SELF } from "../helpers/node-harness";

describe("GET /health", () => {
  it("returns 200 with status ok and version 1.0.0", async () => {
    const res = await SELF.fetch("https://edge-reader.test/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok", version: "1.0.0" });
  });
});
