/**
 * Responsibility: Security tests for the /v1/* auth middleware — bypass attempts and
 * non-leakage of the raw key. Offline. Denied-request assertions go through the shared
 * expectAccessDenied fixture to avoid repeating the 403/ACCESS_DENIED block.
 */
import { describe, expect, it, vi } from "vitest";
import { app } from "../../src/app";
import { auth } from "../../src/middleware/auth";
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
    const padded = `Bearer   ${KEY}  `;
    const fakeC = {
      req: {
        header: (name: string) => (name.toLowerCase() === "authorization" ? padded : undefined),
      },
      env: { API_KEYS_HASHED: hash },
      header: () => undefined,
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
    const res = await app.request("/v1/capabilities", {}, await envWith(await sha256Hex(KEY)));
    expect(res.status).toBe(403);
    expect((JSON.parse(await res.text()) as ErrorBody).error.code).toBe("ACCESS_DENIED");
    expect(res.headers.get("WWW-Authenticate")).toBe('Bearer realm="edge-reader"');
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
    const deniedText = await denied.text();
    expect((JSON.parse(deniedText) as ErrorBody).error.code).toBe("ACCESS_DENIED");
    expect(deniedText).not.toContain(KEY);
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
