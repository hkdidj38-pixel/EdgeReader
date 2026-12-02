/**
 * Responsibility: Shared offline auth fixtures/helpers for the auth unit and security tests.
 * The hash function is imported from src/security/authorization.ts (single source of truth)
 * instead of being re-implemented here, and the denied-request assertion lives here so the
 * unit and security tests do not repeat the request -> 403 -> ACCESS_DENIED block.
 */
import { expect } from "vitest";
import { createApp } from "../../src/app";
import type { Env } from "../../src/config";
import { sha256Hex } from "../../src/security/authorization";

export { sha256Hex };

export interface ErrorBody {
  error: { code: string; message: string; request_id: string; retryable: boolean };
}

/**
 * Build the worker env with a single hashed key (plus the vars createApp requires).
 * Omit the hash to model a deployment with no configured keys (fails closed).
 */
export async function envWith(hash?: string): Promise<Env> {
  const env: Record<string, string | undefined> = {
    API_KEYS_HASHED: hash,
    SERVER_SECRET: "test-server-secret",
    POST_FORMS: "disabled",
    ROBOTS_POLICY: "fail_closed",
    EGRESS_MODE: "allowlist",
    ALLOW_SINGLE_LABEL_HOSTS: "false",
    SNAPSHOT_TTL_SECONDS: "900",
  };
  return env as unknown as Env;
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
 * Request /v1/capabilities through the real Hono app and assert the middleware denies it
 * with a 403 ACCESS_DENIED body. Returns the parsed error body for further shape assertions.
 */
export async function expectAccessDenied(
  headers: Record<string, string> = {},
  env?: Env,
): Promise<ErrorBody> {
  const app = createApp(env ?? (await envWith()));
  const res = await app.request("/v1/capabilities", { headers });
  expect(res.status).toBe(403);
  const body = (await res.json()) as ErrorBody;
  expect(body.error.code).toBe("ACCESS_DENIED");
  return body;
}
