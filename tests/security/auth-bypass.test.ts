/**
 * Responsibility: Security tests for the /v1/* auth middleware — bypass attempts and
 * non-leakage of the raw key. Offline. Denied-request assertions go through the shared
 * expectAccessDenied fixture to avoid repeating the 403/ACCESS_DENIED block.
 */
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/app";
import type { Env } from "../../src/config";
import { authMiddleware } from "../../src/middleware/auth";
import { type ErrorBody, envWith, expectAccessDenied, sha256Hex } from "../helpers/auth-fixtures";

const KEY = "security-test-key-xyz789";

describe("auth bypass attempts", () => {
  it("empty Authorization header -> 403 ACCESS_DENIED", async () => {
    await expectAccessDenied({ Authorization: "" }, await envWith(await sha256Hex(KEY)));
  });

  it("'Bearer ' with no key -> 403 ACCESS_DENIED", async () => {
    await expectAccessDenied({ Authorization: "Bearer " }, await envWith(await sha256Hex(KEY)));
  });

  it("whitespace-padded key does not match (middleware-level, exact compare)", async () => {
    const hash = await sha256Hex(KEY);
    let nextCalled = false;
    const setHeaders: Record<string, string> = {};
    const fakeC = {
      req: {
        header: (name: string) =>
          name.toLowerCase() === "authorization" ? `Bearer   ${KEY}  ` : undefined,
      },
      set: () => undefined,
      header: (name: string, value: string) => {
        setHeaders[name] = value;
      },
    };
    const handler = authMiddleware({
      API_KEYS_HASHED: hash,
    } as unknown as Env) as unknown as (
      c: typeof fakeC,
      next: () => Promise<void>,
    ) => Promise<void>;
    await expect(
      handler(fakeC, async () => {
        nextCalled = true;
      }),
    ).rejects.toThrowError("A valid API key is required.");
    expect(nextCalled).toBe(false);
    expect(setHeaders["WWW-Authenticate"]).toBe('Bearer realm="edge-reader"');
  });

  it("a key with embedded whitespace does not match -> 403 ACCESS_DENIED", async () => {
    await expectAccessDenied(
      { Authorization: `Bearer ${KEY} x` },
      await envWith(await sha256Hex(KEY)),
    );
  });

  it("Bearer key with spaces -> 403 ACCESS_DENIED", async () => {
    // A key with embedded whitespace is malformed under the strict /^Bearer\s+(\S+)$/ regex,
    // never hashed, and denied outright.
    await expectAccessDenied(
      { Authorization: `Bearer ${KEY} with spaces` },
      await envWith(await sha256Hex(KEY)),
    );
  });

  it("403 response carries WWW-Authenticate challenge header", async () => {
    const app = createApp(await envWith(await sha256Hex(KEY)));
    const res = await app.request("/v1/capabilities", {});
    expect(res.status).toBe(403);
    expect((JSON.parse(await res.text()) as ErrorBody).error.code).toBe("ACCESS_DENIED");
    expect(res.headers.get("WWW-Authenticate")).toBe('Bearer realm="edge-reader"');
  });

  it("case-varied header names still authenticate (HTTP case-insensitive)", async () => {
    const env = await envWith(await sha256Hex(KEY));
    const app = createApp(env);
    const lower = await app.request("/v1/capabilities", {
      headers: { authorization: `Bearer ${KEY}` },
    });
    expect(lower.status).toBe(200);
    const lowerX = await app.request("/v1/capabilities", { headers: { "x-api-key": KEY } });
    expect(lowerX.status).toBe(200);
  });

  it("raw key never appears in the response body", async () => {
    const app = createApp(await envWith(await sha256Hex(KEY)));
    const ok = await app.request("/v1/capabilities", {
      headers: { Authorization: `Bearer ${KEY}` },
    });
    expect(await ok.text()).not.toContain(KEY);
    const denied = await app.request("/v1/capabilities", {});
    const deniedText = await denied.text();
    expect((JSON.parse(deniedText) as ErrorBody).error.code).toBe("ACCESS_DENIED");
    expect(deniedText).not.toContain(KEY);
  });

  it("raw key never appears in captured console/log output", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const app = createApp(await envWith(await sha256Hex(KEY)));
    try {
      await app.request("/v1/capabilities", { headers: { Authorization: `Bearer ${KEY}` } });
      await app.request("/v1/capabilities", { headers: { Authorization: "Bearer wrong" } });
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
