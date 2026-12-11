/**
 * Responsibility: GET /openapi.json — static OpenAPI 3 description of the
 * implemented REST surface. Hand-maintained to match src/schemas/* exactly;
 * no runtime generation and no untrusted content. Describes the same routes
 * on Worker and Node.js runtimes (auth: EdgeReader API key, sent as
 * X-Api-Key or Authorization: Bearer; on hosted Apify Server Actors the
 * platform consumes Authorization for the Apify token, so X-Api-Key is the
 * recommended EdgeReader credential header there).
 */
import type { Context } from "hono";

export const OPENAPI_DOC: Record<string, unknown> = {
  openapi: "3.0.3",
  info: {
    title: "EdgeReader",
    version: "1.0.0",
    description:
      "Stateless, signed-snapshot static web reader. No JavaScript execution, no browser. Page content is untrusted data.",
  },
  paths: {
    "/health": { get: { summary: "Liveness probe", responses: { "200": { description: "OK" } } } },
    "/v1/capabilities": {
      get: {
        summary: "Capability contract",
        responses: { "200": { description: "Capabilities" } },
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
        responses: { "200": { description: "Snapshot + snapshot_token" } },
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
        responses: { "200": { description: "New snapshot + snapshot_token" } },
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
                  snapshot_id: { type: "string" },
                  snapshot_token: { type: "string" },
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
        responses: { "200": { description: "Extraction result" } },
      },
    },
    "/v1/authorize": {
      post: {
        summary:
          "Mint a single-use POST authorization token (only when POST_FORMS=authorized_only)",
        responses: { "200": { description: "authorization_token + expires_at" } },
      },
    },
    "/mcp": {
      post: {
        summary:
          "MCP Streamable HTTP endpoint (tools: edge_open, edge_act, edge_extract, edge_authorize)",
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
