/**
 * Responsibility: Shared offline auth fixtures/helpers for the auth unit and security tests.
 * The hash function is imported from src/middleware/auth.ts (single source of truth) instead of
 * being re-implemented here, and the denied-request assertion lives here so the unit and
 * security tests do not repeat the request -> 403 -> ACCESS_DENIED block.
 */
import { expect } from "vitest";
import { app } from "../../src/app";
import { sha256Hex } from "../../src/middleware/auth";

export { sha256Hex };

export interface ErrorBody {
  error: { code: string; message: string; request_id: string; retryable: boolean };
}

export type AppEnv = Record<string, string>;

/** Build the worker env with a single hashed key. */
export async function envWith(hash: string): Promise<{ API_KEYS_HASHED: string }> {
  return { API_KEYS_HASHED: hash };
}

/** `Authorization: Bearer <key>` header map. */
export function bearer(key: string): Record<string, string> {
  return { Authorization: `Bearer ${key}` };
}

/** `X-Api-Key: <key>` header map. */
export function xApiKey(key: string): Record<string, string> {
  return { "X-Api-Key": key };
}

/**
 * Request /v1/capabilities through the real Hono app and assert the middleware denies it with
 * a 403 ACCESS_DENIED body. Returns the parsed error body for further shape assertions.
 */
export async function expectAccessDenied(
  headers: Record<string, string> = {},
  env: AppEnv = {},
): Promise<ErrorBody> {
  const res = await app.request("/v1/capabilities", { headers }, env);
  expect(res.status).toBe(403);
  const body = (await res.json()) as ErrorBody;
  expect(body.error.code).toBe("ACCESS_DENIED");
  return body;
}
