/**
 * Responsibility: Unit tests for the /v1/* auth middleware (via the real Hono app). Offline.
 */
import { describe, expect, it } from "vitest";
import { app } from "../../src/app";
import { type ErrorBody, envWith, sha256Hex } from "../helpers/auth-fixtures";

const KEY = "unit-test-key-abc123";

describe("auth middleware", () => {
  it("no header -> 403 ACCESS_DENIED with §9 error shape", async () => {
    const res = await app.request("/v1/capabilities", {}, await envWith(await sha256Hex(KEY)));
    expect(res.status).toBe(403);
    const body = (await res.json()) as ErrorBody;
    expect(body.error.code).toBe("ACCESS_DENIED");
    expect(typeof body.error.message).toBe("string");
    expect(body.error.request_id).toMatch(/^req_/);
    expect(body.error.retryable).toBe(false);
  });

  it("invalid Bearer key -> 403 ACCESS_DENIED", async () => {
    const res = await app.request(
      "/v1/capabilities",
      { headers: { Authorization: "Bearer wrong-key" } },
      await envWith(await sha256Hex(KEY)),
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as ErrorBody;
    expect(body.error.code).toBe("ACCESS_DENIED");
  });

  it("valid Bearer key -> 200", async () => {
    const res = await app.request(
      "/v1/capabilities",
      { headers: { Authorization: `Bearer ${KEY}` } },
      await envWith(await sha256Hex(KEY)),
    );
    expect(res.status).toBe(200);
  });

  it("valid X-Api-Key -> 200", async () => {
    const res = await app.request(
      "/v1/capabilities",
      { headers: { "X-Api-Key": KEY } },
      await envWith(await sha256Hex(KEY)),
    );
    expect(res.status).toBe(200);
  });

  it("missing API_KEYS_HASHED fails closed (deny all) -> 403", async () => {
    const res = await app.request(
      "/v1/capabilities",
      { headers: { Authorization: `Bearer ${KEY}` } },
      {},
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as ErrorBody;
    expect(body.error.code).toBe("ACCESS_DENIED");
  });

  it("hashed-key list tolerates surrounding whitespace -> 200", async () => {
    const res = await app.request(
      "/v1/capabilities",
      { headers: { Authorization: `Bearer ${KEY}` } },
      { API_KEYS_HASHED: `  ${await sha256Hex(KEY)}  ` },
    );
    expect(res.status).toBe(200);
  });

  it("malformed Authorization falls back to a valid X-Api-Key -> 200", async () => {
    const res = await app.request(
      "/v1/capabilities",
      { headers: { Authorization: "Basic abc", "X-Api-Key": KEY } },
      await envWith(await sha256Hex(KEY)),
    );
    expect(res.status).toBe(200);
  });

  it("empty X-Api-Key -> 403 ACCESS_DENIED", async () => {
    const res = await app.request(
      "/v1/capabilities",
      { headers: { "X-Api-Key": "" } },
      await envWith(await sha256Hex(KEY)),
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as ErrorBody;
    expect(body.error.code).toBe("ACCESS_DENIED");
  });

  it("/health stays public (no auth) -> 200", async () => {
    const res = await app.request("/health", {}, {});
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok", version: "1.0.0" });
  });
});
