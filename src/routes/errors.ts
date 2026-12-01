/**
 * Responsibility: Shared §9 error mapping for every /v1 route: the taxonomy code -> HTTP status
 * table, the uniform error body builder, and the shared pipeline failure shape. New file outside
 * the §5 tree — flagged in the PR: extracting it is what keeps the error contract from being
 * duplicated across open/act/extract/authorize handlers.
 */
import type { ContentfulStatusCode } from "hono/utils/http-status";

/** §9 error taxonomy: code -> HTTP status. */
export const STATUS_BY_CODE: Record<string, number> = {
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

export function statusFor(code: string): ContentfulStatusCode {
  return (STATUS_BY_CODE[code] ?? 500) as ContentfulStatusCode;
}

export interface ApiFailure {
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
}

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    request_id: string;
    retryable: boolean;
    details?: Record<string, unknown>;
  };
}

/** Uniform §9 error body; a fresh request_id is minted per response. */
export function errorBody(
  code: string,
  message: string,
  details?: Record<string, unknown>,
): ApiErrorBody {
  return {
    error: {
      code,
      message,
      request_id: `req_${crypto.randomUUID()}`,
      retryable: false,
      ...(details !== undefined && Object.keys(details).length > 0 ? { details } : {}),
    },
  };
}
