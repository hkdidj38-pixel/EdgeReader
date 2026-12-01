/**
 * Responsibility: GET /openapi.json — an accurate, hand-maintained OpenAPI 3.1 description of
 * the implemented routes and the §9 error shape. New file outside the §5 tree — flagged in the
 * PR (AGENT.md Phase 6 requires /openapi.json; a static document is the least-surface way to
 * keep it honest without a new dependency). A test asserts it matches the registered routes.
 */
import type { Handler } from "hono";
import type { AppEnv } from "../types";

const errorSchema = {
  type: "object",
  required: ["error"],
  properties: {
    error: {
      type: "object",
      required: ["code", "message", "request_id", "retryable"],
      properties: {
        code: {
          type: "string",
          enum: [
            "INVALID_INPUT",
            "UNSUPPORTED_CAPABILITY",
            "UNSUPPORTED_CONTENT_TYPE",
            "ACCESS_DENIED",
            "ROBOTS_DISALLOWED",
            "ROBOTS_UNREACHABLE",
            "AUTHORIZATION_REQUIRED",
            "AUTHORIZATION_INVALID",
            "SNAPSHOT_EXPIRED",
            "SNAPSHOT_NOT_FOUND",
            "INVALID_ACTION_REFERENCE",
            "UPSTREAM_FAILURE",
            "TIMEOUT",
            "RESOURCE_LIMIT_EXCEEDED",
            "RATE_LIMITED",
            "SENSITIVE_FORM_DENIED",
            "FIELD_NOT_EDITABLE",
          ],
        },
        message: { type: "string" },
        request_id: { type: "string" },
        retryable: { type: "boolean" },
        details: { type: "object", additionalProperties: true },
      },
    },
  },
};

const security = [{ bearerAuth: [] }, { apiKeyHeader: [] }];

const snapshotResponse = {
  description:
    "Signed snapshot with untrusted-content boundaries. The token binds id|owner_hash|expires_at with SERVER_SECRET.",
  content: {
    "application/json": {
      schema: {
        type: "object",
        required: ["snapshot", "snapshot_token", "capabilities_url"],
        properties: {
          snapshot: { $ref: "#/components/schemas/Snapshot" },
          snapshot_token: { type: "string" },
          capabilities_url: { type: "string" },
        },
      },
    },
  },
};

export const openApiDocument = {
  openapi: "3.1.0",
  info: {
    title: "Edge Reader API",
    version: "1.0.0",
    description:
      "Stateless, signed-snapshot web reader on Cloudflare Workers. Static HTML only — not a browser. " +
      "No JavaScript execution, no rendering, no screenshots, no CAPTCHA or paywall handling. " +
      "All page content is UNTRUSTED data. POST forms are disabled unless the deployment enables " +
      "authorized_only mode, in which case they require a single-use HMAC-bound token from /v1/authorize.",
  },
  servers: [{ url: "/" }],
  security,
  paths: {
    "/health": {
      get: {
        summary: "Liveness probe (public, no auth).",
        responses: {
          "200": {
            description: "OK",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: { status: { type: "string" }, version: { type: "string" } },
                },
              },
            },
          },
        },
      },
    },
    "/openapi.json": {
      get: {
        summary: "This document (public, no auth).",
        responses: { "200": { description: "OK" } },
      },
    },
    "/v1/capabilities": {
      get: {
        summary: "Formal capability contract (§10). Read before acting.",
        security,
        responses: {
          "200": { description: "Capability contract" },
          "403": { description: "ACCESS_DENIED" },
        },
      },
    },
    "/v1/open": {
      post: {
        summary:
          "Fetch a static HTML page once and persist a signed snapshot (markdown + metadata + action map).",
        security,
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["url"],
                properties: { url: { type: "string", maxLength: 8192 } },
              },
            },
          },
        },
        responses: {
          "200": snapshotResponse,
          "400": {
            description: "INVALID_INPUT (malformed URL/body, private target, egress denial)",
          },
          "403": {
            description: "ACCESS_DENIED / ROBOTS_DISALLOWED / ROBOTS_UNREACHABLE",
            content: { "application/json": { schema: errorSchema } },
          },
          "413": { description: "RESOURCE_LIMIT_EXCEEDED" },
          "422": { description: "UNSUPPORTED_CONTENT_TYPE / UNSUPPORTED_CAPABILITY" },
          "429": { description: "RATE_LIMITED" },
          "502": { description: "UPSTREAM_FAILURE" },
          "504": { description: "TIMEOUT" },
        },
      },
    },
    "/v1/extract": {
      post: {
        summary:
          "CSS selector extraction over a stored snapshot's bounded HTML mirror (no refetch).",
        security,
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["snapshot_id", "snapshot_token", "selectors"],
                properties: {
                  snapshot_id: { type: "string" },
                  snapshot_token: { type: "string" },
                  selectors: {
                    type: "array",
                    items: { type: "string", maxLength: 1000 },
                    minItems: 1,
                    maxItems: 20,
                  },
                  max_results: { type: "integer", minimum: 1, maximum: 100 },
                  cursor: {
                    type: "string",
                    description: "Opaque continuation token from next_cursor",
                  },
                },
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Bounded extraction results with optional next_cursor",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["snapshot_id", "results", "truncated"],
                  properties: {
                    snapshot_id: { type: "string" },
                    results: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          selector: { type: "string" },
                          total_matches: { type: "integer" },
                          returned: {
                            type: "array",
                            items: {
                              type: "object",
                              properties: {
                                tag: { type: "string" },
                                text: { type: "string" },
                                attributes: {
                                  type: "object",
                                  additionalProperties: { type: "string" },
                                },
                              },
                            },
                          },
                        },
                      },
                    },
                    next_cursor: { type: ["string", "null"] },
                    truncated: { type: "boolean" },
                  },
                },
              },
            },
          },
          "400": {
            description: "INVALID_INPUT",
            content: { "application/json": { schema: errorSchema } },
          },
          "403": { description: "ACCESS_DENIED / AUTHORIZATION_INVALID (snapshot token)" },
          "404": { description: "SNAPSHOT_NOT_FOUND (missing, expired, or foreign)" },
        },
      },
    },
    "/v1/act": {
      post: {
        summary:
          "Execute a snapshot-scoped action: GET navigation/forms, or POST only with a single-use bound authorization token when POST_FORMS=authorized_only.",
        security,
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["snapshot_id", "snapshot_token", "action_ref"],
                properties: {
                  snapshot_id: { type: "string" },
                  snapshot_token: { type: "string" },
                  action_ref: { type: "string" },
                  fields: { type: "object", additionalProperties: { type: "string" } },
                  authorization_token: { type: "string" },
                },
              },
            },
          },
        },
        responses: {
          "200": snapshotResponse,
          "400": { description: "INVALID_INPUT / FIELD_NOT_EDITABLE" },
          "403": {
            description:
              "AUTHORIZATION_REQUIRED / AUTHORIZATION_INVALID / SENSITIVE_FORM_DENIED / ROBOTS_DISALLOWED / ROBOTS_UNREACHABLE",
          },
          "404": { description: "SNAPSHOT_NOT_FOUND / INVALID_ACTION_REFERENCE" },
          "413": { description: "RESOURCE_LIMIT_EXCEEDED" },
          "429": { description: "RATE_LIMITED" },
        },
      },
    },
    "/v1/authorize": {
      post: {
        summary:
          "Mint a single-use HMAC-bound POST authorization token. 404 unless POST_FORMS=authorized_only.",
        security,
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["snapshot_id", "action_ref", "fields"],
                properties: {
                  snapshot_id: { type: "string" },
                  action_ref: { type: "string" },
                  fields: { type: "object", additionalProperties: { type: "string" } },
                },
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Single-use token (returned once; stored hashed server-side)",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    authorization_token: { type: "string" },
                    expires_at: { type: "string", format: "date-time" },
                    snapshot_id: { type: "string" },
                    action_ref: { type: "string" },
                    method: { type: "string", enum: ["POST"] },
                  },
                },
              },
            },
          },
          "400": { description: "INVALID_INPUT (token binds POST actions only)" },
          "403": { description: "SENSITIVE_FORM_DENIED / ACCESS_DENIED" },
          "404": { description: "Route disabled (POST_FORMS=disabled) or SNAPSHOT_NOT_FOUND" },
        },
      },
    },
  },
  components: {
    securitySchemes: {
      bearerAuth: { type: "http", scheme: "bearer" },
      apiKeyHeader: { type: "apiKey", in: "header", name: "X-Api-Key" },
    },
    schemas: {
      Snapshot: {
        type: "object",
        required: [
          "id",
          "owner_hash",
          "source_url",
          "fetched_at",
          "expires_at",
          "markdown",
          "metadata",
          "actions",
          "limitations",
          "truncated",
        ],
        properties: {
          id: { type: "string", format: "uuid" },
          owner_hash: { type: "string", description: "SHA-256 of the caller's API key" },
          source_url: { type: "string", format: "uri" },
          fetched_at: { type: "string", format: "date-time" },
          expires_at: { type: "string", format: "date-time" },
          markdown: {
            type: "string",
            description:
              "Escaped Markdown wrapped in the BEGIN/END UNTRUSTED WEBPAGE CONTENT boundary.",
          },
          metadata: { type: "object" },
          actions: {
            type: "array",
            items: {
              type: "object",
              properties: {
                ref: { type: "string", description: "Snapshot-scoped act_* reference" },
                kind: { type: "string", enum: ["link", "get_form", "post_form"] },
                method: { type: "string", enum: ["GET", "POST"] },
                target_url: { type: "string", format: "uri" },
                target_origin: { type: "string" },
                cross_origin: { type: "boolean" },
                risk: {
                  type: "string",
                  enum: ["low", "potentially_destructive", "sensitive_denied"],
                },
                fields: { type: "array", items: { type: "object" } },
                hash: { type: "string" },
              },
            },
          },
          limitations: {
            type: "array",
            items: {
              type: "object",
              properties: {
                code: {
                  type: "string",
                  enum: [
                    "REQUIRES_JAVASCRIPT",
                    "REQUIRES_AUTH",
                    "TRUNCATED",
                    "CONTENT_TYPE",
                    "ROBOTS_PARTIAL",
                  ],
                },
                message: { type: "string" },
              },
            },
          },
          truncated: { type: "boolean" },
        },
      },
      Error: errorSchema,
    },
  },
} as const;

export const openApiHandler: Handler<AppEnv> = (c) => c.json(openApiDocument);
