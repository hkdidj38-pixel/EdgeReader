/**
 * Responsibility: Security tests for the /v1/* auth middleware — bypass attempts and
 * non-leakage of the raw key. Offline.
 */
import { describe, expect, it, vi } from "vitest";
import { app } from "../../src/app";
import { auth } from "../../src/middleware/auth";

const KEY = "security-test-key-xyz789";

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function envWith(hash: string): Promise<{ API_KEYS_HASHED: string }> {
  return { API_KEYS_HASHED: hash };
}

interface ErrorBody {
  error: { code: string; message: string; request_id: string; retryable: boolean };
}

describe("auth bypass attempts", () => {
  it("empty Authorization header -> 403 ACCESS_DENIED", async () => {
    const res = await app.request(
      "/v1/capabilities",
      { headers: { Authorization: "" } },
      await envWith(await sha256Hex(KEY)),
    );
    expect(res.status).toBe(403);
    expect(((await res.json()) as ErrorBody).error.code).toBe("ACCESS_DENIED");
  });

  it("'Bearer ' with no key -> 403 ACCESS_DENIED", async () => {
    const res = await app.request(
      "/v1/capabilities",
      { headers: { Authorization: "Bearer " } },
      await envWith(await sha256Hex(KEY)),
    );
    expect(res.status).toBe(403);
    expect(((await res.json()) as ErrorBody).error.code).toBe("ACCESS_DENIED");
  });

  it("whitespace-padded key does not match (middleware-level, exact compare)", async () => {
    const hash = await sha256Hex(KEY);
    let nextCalled = false;
    const padded = `Bearer   ${KEY}  `;
    const fakeC = {
      req: {
        header: (name: string) => (name.toLowerCase() === "authorization" ? padded : undefined),
      },
      env: { API_KEYS_HASHED: hash },
      json: (body: unknown, status: number) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { "content-type": "application/json" },
        }),
    };
    const handler = auth as unknown as (
      c: typeof fakeC,
      next: () => Promise<void>,
    ) => Promise<Response | undefined>;
    const res = await handler(fakeC, async () => {
      nextCalled = true;
    });
    expect(nextCalled).toBe(false);
    expect(res).toBeInstanceOf(Response);
    expect((res as Response).status).toBe(403);
  });

  it("a key with embedded whitespace does not match -> 403 ACCESS_DENIED", async () => {
    const res = await app.request(
      "/v1/capabilities",
      { headers: { Authorization: `Bearer ${KEY} x` } },
      await envWith(await sha256Hex(KEY)),
    );
    expect(res.status).toBe(403);
    expect(((await res.json()) as ErrorBody).error.code).toBe("ACCESS_DENIED");
  });

  it("case-varied header names still authenticate (HTTP case-insensitive)", async () => {
    const env = await envWith(await sha256Hex(KEY));
    const lower = await app.request(
      "/v1/capabilities",
      { headers: { authorization: `Bearer ${KEY}` } },
      env,
    );
    expect(lower.status).toBe(200);
    const lowerX = await app.request("/v1/capabilities", { headers: { "x-api-key": KEY } }, env);
    expect(lowerX.status).toBe(200);
  });

  it("raw key never appears in the response body", async () => {
    const env = await envWith(await sha256Hex(KEY));
    const ok = await app.request(
      "/v1/capabilities",
      { headers: { Authorization: `Bearer ${KEY}` } },
      env,
    );
    expect(await ok.text()).not.toContain(KEY);
    const denied = await app.request("/v1/capabilities", {}, env);
    expect(await denied.text()).not.toContain(KEY);
  });

  it("raw key never appears in captured console/log output", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const env = await envWith(await sha256Hex(KEY));
    try {
      await app.request("/v1/capabilities", { headers: { Authorization: `Bearer ${KEY}` } }, env);
      await app.request("/v1/capabilities", { headers: { Authorization: "Bearer wrong" } }, env);
      const captured = [...log.mock.calls, ...error.mock.calls, ...warn.mock.calls]
        .flat()
        .join(" ");
      expect(captured).not.toContain(KEY);
    } finally {
      log.mockRestore();
      error.mockRestore();
      warn.mockRestore();
    }
  });
});
