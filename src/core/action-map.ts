/**
 * Responsibility: Convert parsed links/forms into snapshot-scoped action references with
 * canonical targets, risk classification (§8.5 deny categories), deployment caps (§8.3), and
 * definition hashes. Never trusts agent-supplied URLs: every target goes through url-policy
 * canonicalization, and refs are meaningless outside the snapshot that minted them.
 */
import { sha256Hex } from "../middleware/auth";
import type { ActionRef, FormField } from "../types";
import type { ParsedPage } from "./parser";
import { canonicalize } from "./url-policy";

/** Payment denylist (§8.5): field name / URL / submit text match -> sensitive_denied. */
const PAYMENT_PATTERN = /card|cvv|payment|checkout|billing|stripe|paypal/i;
/** Destructive denylist (§8.5 / architecture §7.2) -> potentially_destructive. */
const DESTRUCTIVE_PATTERN =
  /delete|remove|destroy|logout|signout|cancel_account|unsubscribe|reset_password/i;

export interface ActionMapLimits {
  maxLinks: number;
  maxForms: number;
  maxFieldsPerForm: number;
}

/** AGENT.md §8.3 caps. Deployment constants, not per-request overrides. */
export const DEFAULT_ACTION_MAP_LIMITS: ActionMapLimits = {
  maxLinks: 2000,
  maxForms: 100,
  maxFieldsPerForm: 100,
};

export interface ActionMapResult {
  actions: ActionRef[];
  truncated: boolean;
  skipped: number;
}

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** Base62-encode a UTF-8 string (big-endian BigInt interpretation). */
function toBase62(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  if (n === 0n) return "0";
  let out = "";
  while (n > 0n) {
    out = BASE62.charAt(Number(n % 62n)) + out;
    n /= 62n;
  }
  return out;
}

type Risk = ActionRef["risk"];

/**
 * Deny-category classification (AGENT.md §8.5). Password/file inputs and payment patterns are
 * hard-denied; destructive patterns are flagged for explicit authorization.
 */
function classifyFormRisk(
  fields: FormField[],
  targetUrl: string,
  submitText: string | undefined,
): Risk {
  if (fields.some((f) => f.type === "password" || f.type === "file")) return "sensitive_denied";
  const names = fields.map((f) => f.name).join("\n");
  if (
    PAYMENT_PATTERN.test(names) ||
    PAYMENT_PATTERN.test(targetUrl) ||
    (submitText !== undefined && PAYMENT_PATTERN.test(submitText))
  ) {
    return "sensitive_denied";
  }
  if (
    DESTRUCTIVE_PATTERN.test(names) ||
    DESTRUCTIVE_PATTERN.test(targetUrl) ||
    (submitText !== undefined && DESTRUCTIVE_PATTERN.test(submitText))
  ) {
    return "potentially_destructive";
  }
  return "low";
}

/**
 * Build the action map for a parsed page. `nonce` is fresh per call, so refs are unique within
 * a snapshot and differ across two snapshots of identical content (unpredictable, snapshot-scoped).
 */
export async function buildActionMap(
  parsed: ParsedPage,
  baseUrl: string,
  limits: ActionMapLimits = DEFAULT_ACTION_MAP_LIMITS,
): Promise<ActionMapResult> {
  const actions: ActionRef[] = [];
  let truncated = false;
  let skipped = 0;

  let origin: string | null = null;
  try {
    origin = new URL(baseUrl).origin;
  } catch {
    origin = null;
  }

  const nonce = crypto.randomUUID();
  const ref = (): string => `act_${toBase62(`${nonce}:${actions.length}`)}`;

  let linkCount = 0;
  for (const link of parsed.links) {
    if (linkCount >= limits.maxLinks) {
      truncated = true;
      break;
    }
    const canon = canonicalize(link.href);
    if (canon.error !== null || canon.url === null) {
      skipped++;
      continue;
    }
    const target = canon.url;
    const definition = {
      kind: "link" as const,
      method: "GET" as const,
      target_url: target.href,
      target_origin: target.origin,
      cross_origin: origin !== null && target.origin !== origin,
      risk: "low" as const,
    };
    actions.push({ ref: ref(), ...definition, hash: await sha256Hex(JSON.stringify(definition)) });
    linkCount++;
  }

  let formCount = 0;
  for (const form of parsed.forms) {
    if (formCount >= limits.maxForms) {
      truncated = true;
      break;
    }
    const canon = canonicalize(form.action);
    if (canon.error !== null || canon.url === null) {
      skipped++;
      continue;
    }
    const target = canon.url;
    const method: "GET" | "POST" = form.method === "POST" ? "POST" : "GET";
    const fields = form.fields.slice(0, limits.maxFieldsPerForm);
    if (fields.length < form.fields.length) truncated = true;
    const definition = {
      kind: method === "POST" ? ("post_form" as const) : ("get_form" as const),
      method,
      target_url: target.href,
      target_origin: target.origin,
      cross_origin: origin !== null && target.origin !== origin,
      risk: classifyFormRisk(fields, target.href, form.submitText),
      fields,
    };
    actions.push({ ref: ref(), ...definition, hash: await sha256Hex(JSON.stringify(definition)) });
    formCount++;
  }

  return { actions, truncated, skipped };
}
