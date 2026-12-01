/**
 * Responsibility: Single cheerio/slim parse producing a shared DOM plus derived link, form,
 * and base-href structures. One parse per document; every consumer (markdown, action map,
 * metadata) reuses ParsedPage instead of re-parsing. Never fetches.
 */
import * as cheerio from "cheerio/slim";
import type { FormField } from "../types";

export interface ParsedDom {
  root: cheerio.CheerioAPI;
  elementCount: number;
}

export interface ParsedLink {
  href: string;
  text: string;
  isExternal: boolean;
}

export interface ParsedForm {
  action: string;
  method: string;
  fields: FormField[];
  submitText: string | undefined;
}

export interface ParsedPage extends ParsedDom {
  baseHref: string | null;
  links: ParsedLink[];
  forms: ParsedForm[];
}

const MAX_ELEMENT_COUNT = 20000;

/** Resolve `raw` against `base`; null when base is missing or the URL is unparseable. */
function resolveUrl(raw: string, base: URL | null): URL | null {
  if (base === null) return null;
  try {
    return new URL(raw, base);
  } catch {
    return null;
  }
}

export function parseHtml(
  html: string,
  baseUrl?: string,
): ParsedPage | { error: { code: string } } {
  const $ = cheerio.load(html);
  const count = $("*").length;
  if (count > MAX_ELEMENT_COUNT) return { error: { code: "RESOURCE_LIMIT_EXCEEDED" } };

  // Effective base for relative URL resolution: <base href> if present, else the page URL.
  const baseRaw = $("base[href]").first().attr("href") ?? null;
  let base: URL | null = null;
  if (baseUrl !== undefined) {
    try {
      base = new URL(baseUrl);
    } catch {
      base = null;
    }
  }
  if (base !== null && baseRaw !== null) {
    base = resolveUrl(baseRaw, base);
  }
  const pageOrigin = base?.origin ?? null;

  const links: ParsedLink[] = [];
  $("a[href]").each((_i, el) => {
    const raw = $(el).attr("href");
    if (raw === undefined || raw === "") return;
    const resolved = resolveUrl(raw, base);
    const href = resolved !== null ? resolved.href : raw;
    const isExternal = resolved !== null && pageOrigin !== null && resolved.origin !== pageOrigin;
    links.push({ href, text: $(el).text().trim(), isExternal });
  });

  const forms: ParsedForm[] = [];
  $("form").each((_i, formEl) => {
    const form$ = $(formEl);
    const actionRaw = form$.attr("action");
    let action: string;
    if (actionRaw === undefined || actionRaw === "") {
      // HTML submit semantics: a form without action posts to the current document URL.
      action = base !== null ? base.href : "";
    } else {
      const resolved = resolveUrl(actionRaw, base);
      action = resolved !== null ? resolved.href : actionRaw;
    }
    const method = (form$.attr("method") ?? "get").toUpperCase();

    const fields: FormField[] = [];
    form$.find("input, select, textarea").each((_j, fieldEl) => {
      const f$ = $(fieldEl);
      const name = f$.attr("name");
      if (name === undefined || name === "") return;
      const tag = (fieldEl as { tagName?: string }).tagName?.toLowerCase() ?? "";
      const type =
        tag === "select"
          ? "select"
          : tag === "textarea"
            ? "textarea"
            : (f$.attr("type") ?? "text").toLowerCase();
      const field: FormField = {
        name,
        type,
        required: f$.attr("required") !== undefined,
        readonly: f$.attr("readonly") !== undefined,
        disabled: f$.attr("disabled") !== undefined,
        hidden: type === "hidden",
      };
      const defaultValue = tag === "textarea" ? f$.text() : f$.attr("value");
      if (defaultValue !== undefined && defaultValue !== "") field.default_value = defaultValue;
      if (tag === "select") {
        const options: string[] = [];
        f$.find("option").each((_k, optEl) => {
          const o$ = $(optEl);
          const value = o$.attr("value") ?? o$.text();
          if (value !== "") options.push(value);
        });
        if (options.length > 0) field.options = options;
      }
      const maxlengthRaw = f$.attr("maxlength");
      if (maxlengthRaw !== undefined) {
        const n = Number(maxlengthRaw);
        if (Number.isFinite(n) && n > 0) field.maxlength = n;
      }
      const pattern = f$.attr("pattern");
      if (pattern !== undefined && pattern !== "") field.pattern = pattern;
      fields.push(field);
    });

    const submitControl = form$.find('button[type="submit"], input[type="submit"]').first();
    const submitText =
      submitControl.text().trim() || submitControl.attr("value")?.trim() || "" || undefined;
    forms.push({ action, method, fields, submitText });
  });

  return { root: $, elementCount: count, baseHref: baseRaw, links, forms };
}
