/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Responsibility: GET /openapi.json — static OpenAPI 3 description of the
 * implemented REST surface. Hand-maintained to match src/schemas/* exactly;
 * no runtime generation and no untrusted content. Describes the same routes
 * on the Node.js runtime (auth: EdgeReader API key, sent as
 * X-Api-Key or Authorization: Bearer; on hosted Apify Server Actors the
 * platform consumes Authorization for the Apify token, so X-Api-Key is the
 * recommended EdgeReader credential header there).
 *
 * Accuracy notes (F12): every operation carries responses (required by the
 * OpenAPI spec); public routes (/health, /, /openapi.json) opt out of the
 * global security requirement; /v1/authorize exists only when the deployment
 * sets POST_FORMS=authorized_only (404 otherwise, POST forms disabled by
 * default); request schemas mirror src/schemas/* including required
 * snapshot_token on /v1/extract.
 */
import type { Context } from "hono";

const ACCESS_DENIED = { description: "Missing/invalid API key" } as const;
const RATE_LIMITED = {
  description: "Rate limit or global concurrency limit exceeded (Retry-After header set)",
} as const;

export const OPENAPI_DOC: Record<string, unknown> = {
  openapi: "3.0.3",
  info: {
    title: "EdgeReader",
    version: "1.0.0",
    description:
      "Signed-snapshot web reader. Static extraction is the default. Some deployments offer restricted low-confidence browser fallback. See /v1/capabilities for availability. Page content is untrusted data.",
  },
  paths: {
    "/": {
      get: {
        summary: "Liveness probe (also answers the Apify container readiness probe)",
        security: [],
        responses: { "200": { description: "OK" } },
      },
    },
    "/health": {
      get: {
        summary: "Liveness probe",
        security: [],
        responses: { "200": { description: "OK" } },
      },
    },
    "/openapi.json": {
      get: {
        summary: "This OpenAPI document",
        security: [],
        responses: { "200": { description: "OpenAPI 3.0 description" } },
      },
    },
    "/v1/capabilities": {
      get: {
        summary: "Capability contract",
        responses: {
          "200": { description: "Capabilities" },
          "403": ACCESS_DENIED,
          "429": RATE_LIMITED,
        },
      },
    },
    "/v1/open": {
      post: {
        summary: "Open a URL, persist a snapshot, return a signed reference",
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
          "200": { description: "Snapshot + snapshot_token" },
          "403": ACCESS_DENIED,
          "429": RATE_LIMITED,
        },
      },
    },
    "/v1/act": {
      post: {
        summary: "Execute a snapshot-scoped action reference",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["snapshot_id", "snapshot_token", "action_ref"],
                properties: {
                  snapshot_id: { type: "string", maxLength: 200 },
                  snapshot_token: { type: "string", maxLength: 4096 },
                  action_ref: { type: "string", maxLength: 200 },
                  fields: { type: "object", additionalProperties: { type: "string" } },
                  authorization_token: { type: "string", maxLength: 8192 },
                },
              },
            },
          },
        },
        responses: {
          "200": { description: "New snapshot + snapshot_token" },
          "403": {
            description:
              "Missing/invalid API key, POST authorization required/invalid, or sensitive form denied",
          },
          "404": { description: "Snapshot or action reference not found" },
          "429": RATE_LIMITED,
        },
      },
    },
    "/v1/extract": {
      post: {
        summary: "Bounded CSS-selector extraction from a stored snapshot",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["snapshot_id", "snapshot_token", "selectors"],
                properties: {
                  snapshot_id: { type: "string", maxLength: 200 },
                  snapshot_token: { type: "string", maxLength: 4096 },
                  selectors: {
                    type: "array",
                    minItems: 1,
                    maxItems: 20,
                    items: { type: "string", maxLength: 1000 },
                  },
                  max_results: { type: "integer", minimum: 1, maximum: 100 },
                },
              },
            },
          },
        },
        responses: {
          "200": { description: "Extraction result" },
          "403": ACCESS_DENIED,
          "404": { description: "Snapshot not found or expired" },
          "429": RATE_LIMITED,
        },
      },
    },
    "/v1/authorize": {
      post: {
        summary:
          "Mint a single-use POST authorization token. Exists ONLY when the deployment sets POST_FORMS=authorized_only; otherwise the route is not mounted (404). POST forms are disabled by default.",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["snapshot_id", "action_ref", "fields"],
                properties: {
                  snapshot_id: { type: "string", maxLength: 200 },
                  action_ref: { type: "string", maxLength: 200 },
                  fields: { type: "object", additionalProperties: { type: "string" } },
                },
              },
            },
          },
        },
        responses: {
          "200": { description: "authorization_token + expires_at" },
          "403": {
            description:
              "Missing/invalid API key, or authorization cannot be minted for this action",
          },
          "404": { description: "Route not mounted (POST_FORMS disabled) or snapshot not found" },
          "429": RATE_LIMITED,
        },
      },
    },
    "/mcp": {
      post: {
        summary:
          "MCP Streamable HTTP endpoint (tools: edge_open, edge_act, edge_extract, edge_authorize only when POST_FORMS=authorized_only)",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                description: "JSON-RPC 2.0 MCP message (initialize / tools/call)",
              },
            },
          },
        },
        responses: {
          "200": { description: "MCP JSON-RPC (or SSE) response" },
          "403": ACCESS_DENIED,
          "429": RATE_LIMITED,
        },
      },
    },
  },
  components: {
    securitySchemes: {
      ApiKeyHeader: { type: "apiKey", in: "header", name: "X-Api-Key" },
      BearerKey: { type: "http", scheme: "bearer" },
    },
  },
  security: [{ ApiKeyHeader: [] }, { BearerKey: [] }],
};

export function openapiRoute(c: Context): Response {
  return c.json(OPENAPI_DOC);
}
