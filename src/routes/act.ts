/**
 * Responsibility: POST /v1/act — execute a snapshot-scoped action (AGENT.md §8.5). Thin handler:
 * verifies principal + snapshot ownership + snapshot token, resolves the stored action reference
 * (agent-supplied URLs are never trusted), enforces deny categories and method policy, and
 * navigates via the shared pipeline (GET; POST only with a single-use bound authorization token
 * when POST_FORMS=authorized_only). Results are new snapshots.
 */
import type { Handler } from "hono";
import { parseConfig } from "../config";
import type { PipelineContext } from "../core/pipeline";
import { runOpenPipeline } from "../core/pipeline";
import { errorBody, statusFor } from "../routes/errors";
import { getSnapshotForRequest } from "../routes/snapshot-request";
import { ActRequestSchema } from "../schemas/act";
import { consumeAuthorizationToken } from "../security/authorization";
import type { ActionRef, AppEnv } from "../types";

/** Build the pipeline context, honoring exactOptionalPropertyTypes (no explicit undefined). */
function pipelineContext(
  c: { env: AppEnv["Bindings"] },
  config: ReturnType<typeof parseConfig>,
  principalHash: string,
): PipelineContext {
  const env = c.env;
  return {
    config,
    db: env.DB as D1Database,
    principalHash,
    ...(env.fetchFn !== undefined ? { fetchFn: env.fetchFn } : {}),
    ...(env.ssrfFn !== undefined ? { ssrfFn: env.ssrfFn } : {}),
    ...(env.robotsCache !== undefined ? { robotsCache: env.robotsCache } : {}),
  };
}

/** Encode validated form fields as the POST body (§8.3: application/x-www-form-urlencoded). */
function encodeFormFields(fields: Record<string, string>): string {
  return Object.keys(fields)
    .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(fields[key] ?? "")}`)
    .join("&");
}

/**
 * Merge agent-supplied field values into a GET target URL with HTML form semantics: every
 * successful control is submitted (stored defaults for untouched fields), disabled fields are
 * excluded, hidden/readonly fields keep their stored value (edits -> FIELD_NOT_EDITABLE), and
 * unknown field names are rejected (INVALID_INPUT).
 */
function applyGetFields(
  action: ActionRef,
  supplied: Record<string, string>,
): { target: string } | { failure: { code: string; message: string } } {
  const known = (action.fields ?? []).map((f) => [f, f.name in supplied] as const);
  const knownNames = new Set((action.fields ?? []).map((f) => f.name));
  for (const name of Object.keys(supplied)) {
    if (!knownNames.has(name)) {
      return { failure: { code: "INVALID_INPUT", message: `Unknown field: ${name}` } };
    }
  }
  for (const [field] of known) {
    if (!(field.name in supplied)) continue;
    if (field.hidden || field.readonly) {
      if (supplied[field.name] !== (field.default_value ?? "")) {
        return {
          failure: { code: "FIELD_NOT_EDITABLE", message: `Field is not editable: ${field.name}` },
        };
      }
    }
  }
  const target = new URL(action.target_url);
  for (const [field, wasSupplied] of known) {
    if (field.disabled) continue; // disabled controls are never successful (HTML semantics)
    if (field.hidden || field.readonly) {
      const value = field.default_value ?? "";
      if (value !== "") target.searchParams.set(field.name, value);
      continue;
    }
    if (wasSupplied) {
      target.searchParams.set(field.name, supplied[field.name]?.slice(0, 4096) ?? "");
      continue;
    }
    // Untouched editable control: submitted with its stored default when it has one.
    const value = field.default_value ?? "";
    if (value !== "") target.searchParams.set(field.name, value);
  }
  return { target: target.toString() };
}

export const actHandler: Handler<AppEnv> = async (c) => {
  const principalHash = c.get("principal_hash");
  if (principalHash === undefined || principalHash === "") {
    return c.json(errorBody("ACCESS_DENIED", "Authentication required."), 403);
  }

  let rawBody: unknown = null;
  try {
    rawBody = await c.req.json();
  } catch {
    rawBody = null;
  }
  const parsedBody = ActRequestSchema.safeParse(rawBody);
  if (!parsedBody.success) {
    return c.json(
      errorBody(
        "INVALID_INPUT",
        "Body must be { snapshot_id, snapshot_token, action_ref, fields?, authorization_token? }.",
      ),
      400,
    );
  }

  const config = parseConfig(c.env as unknown as Record<string, string | undefined>);
  const db = c.env.DB as D1Database;
  const fields = parsedBody.data.fields ?? {};

  // Ownership + snapshot-token verification.
  const loaded = await getSnapshotForRequest(
    db,
    parsedBody.data.snapshot_id,
    principalHash,
    config.serverSecret,
    parsedBody.data.snapshot_token,
  );
  if ("failure" in loaded) {
    return c.json(
      errorBody(loaded.failure.code, loaded.failure.message),
      statusFor(loaded.failure.code),
    );
  }
  const { snapshot } = loaded;

  // Resolve the action strictly against stored references (snapshot-scoped refs).
  const action = snapshot.actions.find((a) => a.ref === parsedBody.data.action_ref);
  if (action === undefined) {
    return c.json(errorBody("INVALID_ACTION_REFERENCE", "Unknown action reference."), 404);
  }

  // Deny categories stay denied even with a token (§8.5).
  if (action.risk === "sensitive_denied") {
    return c.json(errorBody("SENSITIVE_FORM_DENIED", "This action matches a deny category."), 403);
  }

  if (action.method === "GET") {
    const target =
      Object.keys(fields).length > 0
        ? applyGetFields(action, fields)
        : { target: action.target_url };
    if ("failure" in target) {
      return c.json(
        errorBody(target.failure.code, target.failure.message),
        statusFor(target.failure.code),
      );
    }
    const result = await runOpenPipeline(pipelineContext(c, config, principalHash), target.target);
    if ("error" in result) {
      return c.json(
        errorBody(result.error.code, result.error.message, result.error.details),
        statusFor(result.error.code),
      );
    }
    return c.json(
      {
        snapshot: result.snapshot,
        snapshot_token: result.snapshot_token,
        capabilities_url: "/v1/capabilities",
      },
      200,
    );
  }

  // POST flow (§8.5): disabled by default; authorized_only requires a single-use bound token.
  if (config.postForms !== "authorized_only") {
    return c.json(
      errorBody("AUTHORIZATION_REQUIRED", "POST forms are disabled on this deployment."),
      403,
    );
  }
  if (parsedBody.data.authorization_token === undefined) {
    return c.json(
      errorBody(
        "AUTHORIZATION_REQUIRED",
        "POST requires a single-use authorization token from /v1/authorize.",
      ),
      403,
    );
  }

  // Cross-origin POST is a deny category (§8.5) regardless of token validity.
  if (action.cross_origin) {
    return c.json(errorBody("SENSITIVE_FORM_DENIED", "Cross-origin POST is denied."), 403);
  }

  const consumed = await consumeAuthorizationToken({
    db,
    serverSecret: config.serverSecret,
    token: parsedBody.data.authorization_token,
    snapshotId: snapshot.id,
    actionRef: action.ref,
    targetOrigin: action.target_origin,
    fields,
    principalHash,
  });
  if ("error" in consumed) {
    return c.json(errorBody(consumed.error.code, consumed.error.message), 403);
  }

  // Execute exactly once (token consumed first), via the shared pipeline with method POST.
  const result = await runOpenPipeline(
    pipelineContext(c, config, principalHash),
    action.target_url,
    {
      method: "POST",
      body: encodeFormFields(fields),
    },
  );
  if ("error" in result) {
    if (result.error.code === "RATE_LIMITED") {
      const retryAfter = result.error.details?.["retry_after_seconds"];
      c.header("Retry-After", String(typeof retryAfter === "number" ? retryAfter : 60));
    }
    return c.json(
      errorBody(result.error.code, result.error.message, result.error.details),
      statusFor(result.error.code),
    );
  }
  return c.json(
    {
      snapshot: result.snapshot,
      snapshot_token: result.snapshot_token,
      capabilities_url: "/v1/capabilities",
    },
    200,
  );
};
