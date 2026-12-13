/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Responsibility: Generate snapshot-scoped action references (act_*) for ordinary links
 * and forms. Unsafe schemes (javascript:, data:, etc.) and unsupported form encodings are
 * rejected. Every action is bound to its source snapshot; agent-supplied URLs are never
 * trusted — the server resolves a ref back to this stored action.
 */

import type { CheerioAPI } from "cheerio/slim";
import type { ActionRef, FormField, HttpMethod, Limitation } from "../types/index";

export const MAX_LINKS = 2000;
export const MAX_FORMS = 100;
export const MAX_FIELDS_PER_FORM = 100;

const SENSITIVE_NAME = /(card|cvv|payment|checkout|billing|stripe|paypal)/i;
const DESTRUCTIVE_NAME =
  /(delete|remove|destroy|logout|signout|cancel_account|unsubscribe|reset_password)/i;

function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

function toBase62(n: number): string {
  const chars = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  if (n === 0) return "0";
  let out = "";
  let v = n;
  while (v > 0) {
    out = chars[v % 62] + out;
    v = Math.floor(v / 62);
  }
  return out;
}

function safeHttpUrl(raw: string | undefined, base: string): string | null {
  if (!raw) return null;
  const t = raw.trim();
  if (t === "") return null;
  try {
    const u = new URL(t, base);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (u.username || u.password) return null;
    return u.toString();
  } catch {
    return null;
  }
}

function originOf(u: string): string {
  const url = new URL(u);
  return url.origin;
}

function readFields($: CheerioAPI, form: unknown): FormField[] {
  const fields: FormField[] = [];
  const el = form as Parameters<typeof $>[0];
  $(el)
    .find("input, select, textarea")
    .each((_i, node) => {
      if (fields.length >= MAX_FIELDS_PER_FORM) return;
      const $n = $(node);
      const isSelect = (node as { name?: string }).name === "select";
      const type = ($n.attr("type") ?? (isSelect ? "select" : "text")).toLowerCase();
      const name = $n.attr("name");
      if (name === undefined) return;
      const maxlength = $n.attr("maxlength");
      const pattern = $n.attr("pattern");
      const value = $n.attr("value");
      const field: FormField = {
        name,
        type,
        required: $n.attr("required") !== undefined,
        readonly: $n.attr("readonly") !== undefined,
        disabled: $n.attr("disabled") !== undefined,
        hidden: type === "hidden",
        ...(maxlength ? { maxlength: Number(maxlength) } : {}),
        ...(pattern ? { pattern } : {}),
      };
      if (type === "hidden" && value !== undefined) field.default_value = value;
      if (isSelect) {
        field.options = $n
          .find("option")
          .map((_j, o) => $(o).attr("value") ?? $(o).text())
          .get();
      }
      fields.push(field);
    });
  return fields;
}

export interface ActionMapResult {
  actions: ActionRef[];
  limitations: Limitation[];
}

export function buildActionMap($: CheerioAPI, sourceUrl: string): ActionMapResult {
  const actions: ActionRef[] = [];
  const limitations: Limitation[] = [];
  const sourceOrigin = originOf(sourceUrl);
  // Snapshot-scoped prefix: hash of source URL to make refs unpredictable across snapshots
  const scopePrefix = fnv1a(sourceUrl).slice(0, 8);

  // Links (document order).
  let linkCount = 0;
  $("a[href]").each((_i, node) => {
    if (linkCount >= MAX_LINKS) return;
    const href = $(node).attr("href");
    const target = safeHttpUrl(href, sourceUrl);
    if (!target) return;
    linkCount++;
    const targetOrigin = originOf(target);
    const crossOrigin = targetOrigin !== sourceOrigin;
    const label = $(node).text().replace(/\s+/g, " ").trim().slice(0, 300);
    const hash = fnv1a(`GET|${target}`);
    const ref = `act_${scopePrefix}${toBase62(actions.length)}`;
    actions.push({
      ref,
      kind: "link",
      method: "GET",
      target_url: target,
      target_origin: targetOrigin,
      cross_origin: crossOrigin,
      risk: "low",
      hash,
      ...(label ? { label } : {}),
    } as ActionRef);
  });
  if (linkCount >= MAX_LINKS) {
    limitations.push({ code: "TRUNCATED", message: `Link action map capped at ${MAX_LINKS}.` });
  }

  // Forms (document order).
  let formCount = 0;
  $("form").each((_i, node) => {
    if (formCount >= MAX_FORMS) return;
    formCount++;
    const $f = $(node);
    const method = ($f.attr("method") ?? "get").toLowerCase() === "post" ? "POST" : "GET";
    const enctype = ($f.attr("enctype") ?? "application/x-www-form-urlencoded").toLowerCase();
    const actionUrl = $f.attr("action");
    const target = safeHttpUrl(actionUrl, sourceUrl);
    if (!target || enctype !== "application/x-www-form-urlencoded") {
      limitations.push({
        code: "CONTENT_TYPE",
        message: "Form skipped: missing/invalid action or unsupported encoding.",
      });
      return;
    }
    const fields = readFields($, node);
    const targetOrigin = originOf(target);
    const crossOrigin = targetOrigin !== sourceOrigin;

    let risk: ActionRef["risk"] = "low";
    const hasSensitive =
      fields.some(
        (f) => f.type === "password" || f.type === "file" || SENSITIVE_NAME.test(f.name),
      ) || SENSITIVE_NAME.test(target);
    const hasDestructive =
      DESTRUCTIVE_NAME.test(target) || fields.some((f) => DESTRUCTIVE_NAME.test(f.name));
    if (hasSensitive) risk = "sensitive_denied";
    else if (method === "POST" && crossOrigin) risk = "sensitive_denied";
    else if (method === "POST" && hasDestructive) risk = "potentially_destructive";

    const fieldsHash = fnv1a(
      `${method}|${target}|${fields.map((f) => `${f.name}:${f.type}:${f.hidden ? (f.default_value ?? "") : ""}`).join(",")}`,
    );
    const ref = `act_${scopePrefix}${toBase62(actions.length)}`;
    const action: ActionRef = {
      ref,
      kind: method === "POST" ? "post_form" : "get_form",
      method: method as HttpMethod,
      target_url: target,
      target_origin: targetOrigin,
      cross_origin: crossOrigin,
      risk,
      fields,
      hash: fieldsHash,
    };
    actions.push(action);
    if (risk === "sensitive_denied") {
      limitations.push({
        code: "REQUIRES_AUTH",
        message: "Sensitive form present; execution denied.",
      });
    }
  });
  if (formCount >= MAX_FORMS) {
    limitations.push({ code: "TRUNCATED", message: `Form action map capped at ${MAX_FORMS}.` });
  }

  return { actions, limitations };
}
