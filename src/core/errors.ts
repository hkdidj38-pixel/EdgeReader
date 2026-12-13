/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Responsibility: Single ApiError type + code→HTTP status mapping + Hono error middleware
 * (AGENT.md §9). API-level unsupported → HTTP error; page-level limitation → 200 + limits.
 * Never leaks upstream bodies, stack traces, or internal URLs.
 */

import type { Context } from "hono";
import type { ApiError as ApiErrorBody } from "../types/index";

export type ErrorCode =
  | "INVALID_INPUT"
  | "UNSUPPORTED_CAPABILITY"
  | "UNSUPPORTED_CONTENT_TYPE"
  | "ACCESS_DENIED"
  | "ROBOTS_DISALLOWED"
  | "ROBOTS_UNREACHABLE"
  | "AUTHORIZATION_REQUIRED"
  | "AUTHORIZATION_INVALID"
  | "SNAPSHOT_EXPIRED"
  | "SNAPSHOT_NOT_FOUND"
  | "INVALID_ACTION_REFERENCE"
  | "UPSTREAM_FAILURE"
  | "TIMEOUT"
  | "RESOURCE_LIMIT_EXCEEDED"
  | "RATE_LIMITED"
  | "SENSITIVE_FORM_DENIED"
  | "FIELD_NOT_EDITABLE";

const STATUS: Record<ErrorCode, number> = {
  INVALID_INPUT: 400,
  UNSUPPORTED_CAPABILITY: 422,
  UNSUPPORTED_CONTENT_TYPE: 422,
  ACCESS_DENIED: 403,
  ROBOTS_DISALLOWED: 403,
  ROBOTS_UNREACHABLE: 403,
  AUTHORIZATION_REQUIRED: 403,
  AUTHORIZATION_INVALID: 403,
  SNAPSHOT_EXPIRED: 404,
  SNAPSHOT_NOT_FOUND: 404,
  INVALID_ACTION_REFERENCE: 404,
  UPSTREAM_FAILURE: 502,
  TIMEOUT: 504,
  RESOURCE_LIMIT_EXCEEDED: 413,
  RATE_LIMITED: 429,
  SENSITIVE_FORM_DENIED: 403,
  FIELD_NOT_EDITABLE: 400,
};

const RETRYABLE: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  "UPSTREAM_FAILURE",
  "TIMEOUT",
  "RATE_LIMITED",
]);

export class ApiError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;
  readonly snapshotId?: string;
  readonly retryAfterSec?: number;

  constructor(
    code: ErrorCode,
    message: string,
    details?: Record<string, unknown>,
    snapshotId?: string,
    retryAfterSec?: number,
  ) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = STATUS[code];
    this.retryable = RETRYABLE.has(code);
    if (details) this.details = details;
    if (snapshotId) this.snapshotId = snapshotId;
    if (retryAfterSec !== undefined) this.retryAfterSec = retryAfterSec;
  }
}

export function toApiErrorBody(
  err: ApiError,
  requestId: string,
): { error: ApiErrorBody & { snapshot_id?: string } } {
  const inner: ApiErrorBody & { snapshot_id?: string } = {
    code: err.code,
    message: err.message,
    request_id: requestId,
    retryable: err.retryable,
    ...(err.details ? { details: err.details } : {}),
  };
  if (err.snapshotId) inner.snapshot_id = err.snapshotId;
  return { error: inner };
}

export interface ZodLike<T> {
  safeParse(data: unknown): { success: boolean; data?: T };
}

export function validateBody<T>(schema: ZodLike<T>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success || result.data === undefined) {
    throw new ApiError("INVALID_INPUT", "Invalid request body.");
  }
  return result.data;
}

/** Map any thrown error to the standard error envelope. Never leaks internals. */
export function errorResponse(err: unknown, c: Context): Response {
  const requestId = (c.get("requestId" as never) as string | undefined) ?? "req_unknown";
  if (err instanceof ApiError) {
    if (err.code === "RATE_LIMITED") {
      const retryAfterSec = err.retryAfterSec ?? 1;
      c.header("Retry-After", String(retryAfterSec));
      c.header("X-RateLimit-Remaining", "0");
      c.header("X-RateLimit-Reset", String(Math.ceil(Date.now() / 1000) + retryAfterSec));
    }
    return c.json(toApiErrorBody(err, requestId), err.status as never);
  }
  console.error(
    JSON.stringify({ request_id: requestId, code: "INTERNAL", message: "internal error" }),
  );
  return c.json(
    {
      error: {
        code: "UPSTREAM_FAILURE",
        message: "Internal error",
        request_id: requestId,
        retryable: false,
      },
    },
    500 as never,
  );
}

export function errorMiddleware(): (
  c: Context,
  next: () => Promise<void>,
) => Promise<Response | undefined> {
  return async (c, next) => {
    try {
      await next();
      return;
    } catch (err) {
      return errorResponse(err, c);
    }
  };
}
