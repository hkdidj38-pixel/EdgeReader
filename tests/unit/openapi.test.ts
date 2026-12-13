/**
 * OpenAPI accuracy guards (F12): the document must satisfy the structural
 * OpenAPI requirements the old version violated (missing `responses` on
 * operations) and must describe the actual mounted surface: public routes
 * without security, conditional /v1/authorize, required snapshot_token on
 * /v1/extract.
 */
import { describe, expect, it } from "vitest";
import { OPENAPI_DOC } from "../../src/routes/openapi";

interface Op {
  responses?: Record<string, unknown>;
  requestBody?: { content: Record<string, { schema: { required?: string[] } }> };
  security?: unknown[];
  summary?: string;
}

const paths = OPENAPI_DOC.paths as Record<string, Record<string, Op>>;

describe("openapi document", () => {
  it("every operation has responses (OpenAPI-required)", () => {
    for (const [path, ops] of Object.entries(paths)) {
      for (const [method, op] of Object.entries(ops)) {
        expect(op.responses, `${method.toUpperCase()} ${path}`).toBeDefined();
        expect(
          Object.keys(op.responses ?? {}).length,
          `${method.toUpperCase()} ${path}`,
        ).toBeGreaterThan(0);
      }
    }
  });

  it("public routes opt out of global security", () => {
    expect(paths["/health"]?.get?.security).toEqual([]);
    expect(paths["/"]?.get?.security).toEqual([]);
    expect(paths["/openapi.json"]?.get?.security).toEqual([]);
    expect(paths["/v1/open"]?.post?.security).toBeUndefined(); // inherits global requirement
  });

  it("documents authentication errors on every protected operation", () => {
    for (const ops of Object.values(paths)) {
      for (const op of Object.values(ops)) {
        if (op.security?.length === 0) continue;
        expect(op.responses?.["403"]).toMatchObject({
          description: expect.stringContaining("Missing/invalid API key"),
        });
        expect(op.responses?.["401"]).toBeUndefined();
      }
    }
  });

  it("/v1/extract requires snapshot_token (matches schema)", () => {
    const schema = paths["/v1/extract"]?.post?.requestBody?.content["application/json"]?.schema;
    expect(schema?.required).toEqual(
      expect.arrayContaining(["snapshot_id", "snapshot_token", "selectors"]),
    );
  });

  it("/v1/authorize documents its request body and conditional existence", () => {
    const op = paths["/v1/authorize"]?.post;
    expect(op?.summary).toContain("POST_FORMS=authorized_only");
    const schema = op?.requestBody?.content["application/json"]?.schema;
    expect(schema?.required).toEqual(
      expect.arrayContaining(["snapshot_id", "action_ref", "fields"]),
    );
    expect(op?.responses?.["404"]).toBeDefined();
  });

  it("/mcp declares token-tool gating in its summary", () => {
    expect(paths["/mcp"]?.post?.summary).toContain(
      "edge_authorize only when POST_FORMS=authorized_only",
    );
  });
});
