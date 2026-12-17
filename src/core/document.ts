/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Responsibility: Runtime-independent document processing — the single canonical
 * HTML -> outputs pass (parse -> metadata -> action map -> readability ->
 * markdown -> untrusted content HTML). No provider globals or database
 * bindings, environment configuration, persistence, or signing: callers own
 * fetch policy and snapshot storage, and hand this module a fetched document.
 */

import { wrapUntrusted } from "../security/prompt-boundary";
import type { ActionRef, Limitation, PageMetadata } from "../types/index";
import { buildActionMap } from "./action-map";
import { ApiError, type ErrorCode } from "./errors";
import { toMarkdown } from "./markdown";
import { extractMetadata } from "./metadata";
import { parseHtml } from "./parser";
import { selectMain } from "./readability";

/**
 * Canonical cap for the serialized content HTML retained with a snapshot.
 * Applied as a string-length slice, exactly as before this extraction: despite
 * the historical name, the unit is UTF-16 code units, not encoded bytes.
 * Changing the unit would be a deliberate compatibility change, not a refactor.
 */
export const MAX_CONTENT_HTML_BYTES = 500 * 1024;

export interface DocumentOutputs {
  markdown: string;
  metadata: PageMetadata;
  actions: ActionRef[];
  limitations: Limitation[];
  truncated: boolean;
  contentHtml: string;
}

export interface ProcessDocumentOptions {
  /**
   * Set false to skip serializing the untrusted content HTML (output field is
   * "" then). Default true preserves the snapshot contract.
   * The Apify Actor does not consume content HTML and passes false.
   */
  includeContentHtml?: boolean;
}

/** Parse and derive all outputs from one DOM parse. */
export function processDocument(
  html: string,
  finalUrl: string,
  encodingDeclared: string | null,
  fetchedAt: string,
  options: ProcessDocumentOptions = {},
): DocumentOutputs {
  const parsed = parseHtml(html);
  if ("error" in parsed) {
    throw new ApiError(parsed.error.code as ErrorCode, "Document too complex or empty.");
  }
  const $ = parsed.root;
  const metadata = extractMetadata($, finalUrl, encodingDeclared);
  const actionMap = buildActionMap($, finalUrl);
  // Metadata and action-map already read the DOM above; readability may strip
  // in place instead of cloning a second full DOM (identical outputs, measured
  // near-cap memory reduction). This is the one canonical path for all runtimes.
  const readable = selectMain($, { clone: false });
  const contentNode = readable.content[0];
  const md = toMarkdown($, contentNode, finalUrl);
  const contentHtml =
    options.includeContentHtml === false
      ? ""
      : contentNode
        ? $.html(contentNode).slice(0, MAX_CONTENT_HTML_BYTES)
        : "";

  const limitations: Limitation[] = [...actionMap.limitations];
  if (md.truncated) {
    limitations.push({ code: "TRUNCATED", message: "Markdown output truncated at size cap." });
  }
  if (readable.confidence === "low") {
    limitations.push({
      code: "LOW_CONFIDENCE",
      message: "Low main-content confidence; using fallback extraction.",
    });
  }

  return {
    markdown: wrapUntrusted(md.markdown, finalUrl, fetchedAt),
    metadata,
    actions: actionMap.actions,
    limitations,
    truncated: md.truncated,
    contentHtml,
  };
}
