/**
 * Responsibility: Orchestrate the static read pipeline shared by /v1/open and /v1/act:
 * URL validation → SSRF → robots → bounded fetch → single parse → metadata → readability →
 * markdown → action map → snapshot persistence → signed reference. No fetch outside
 * core/fetcher; no DB write outside storage/snapshots.
 */

import { type Config, type Env, loadConfig } from "../config";
import { mintSnapshotToken } from "../security/authorization";
import { wrapUntrusted } from "../security/prompt-boundary";
import { fetchRobots } from "../security/robots";
import type { SsrfDecision } from "../security/ssrf";
import { insertSnapshot, MAX_CONTENT_HTML_BYTES } from "../storage/snapshots";
import type { ActionRef, Limitation, PageMetadata, Snapshot } from "../types/index";
import { buildActionMap } from "./action-map";
import { ApiError, type ErrorCode } from "./errors";
import { type FetchErrorCode, fetchPage } from "./fetcher";
import { toMarkdown } from "./markdown";
import { extractMetadata } from "./metadata";
import { parseHtml } from "./parser";
import { selectMain } from "./readability";
import { canonicalize } from "./url-policy";

export interface PipelineDeps {
  fetchFn?: typeof fetch;
  ssrfCheckFn?: (hostname: string, hop: number) => Promise<SsrfDecision>;
  now?: () => number;
}

export interface OpenPipelineResult {
  snapshot: Snapshot;
  snapshotToken: string;
}

export interface DocumentOutputs {
  markdown: string;
  metadata: PageMetadata;
  actions: ActionRef[];
  limitations: Limitation[];
  truncated: boolean;
  contentHtml: string;
}

const FETCH_CODE_MAP: Record<FetchErrorCode, ErrorCode> = {
  INVALID_INPUT: "INVALID_INPUT",
  UNSUPPORTED_CONTENT_TYPE: "UNSUPPORTED_CONTENT_TYPE",
  UPSTREAM_FAILURE: "UPSTREAM_FAILURE",
  TIMEOUT: "TIMEOUT",
  RESOURCE_LIMIT_EXCEEDED: "RESOURCE_LIMIT_EXCEEDED",
};

/** Persist a parsed document as an owner-scoped snapshot and mint its signed reference. */
export async function persistSignedSnapshot(input: {
  env: Env;
  config: Config;
  outputs: DocumentOutputs;
  finalUrl: string;
  ownerHash: string;
  now?: number;
}): Promise<OpenPipelineResult> {
  const now = input.now ?? Date.now();
  const expiresAt = new Date(now + input.config.snapshotTtlSeconds * 1000).toISOString();
  const snapshot: Snapshot = {
    id: crypto.randomUUID(),
    owner_hash: input.ownerHash,
    source_url: input.finalUrl,
    fetched_at: new Date(now).toISOString(),
    expires_at: expiresAt,
    markdown: input.outputs.markdown,
    metadata: input.outputs.metadata,
    actions: input.outputs.actions,
    limitations: input.outputs.limitations,
    truncated: input.outputs.truncated,
  };
  await insertSnapshot(input.env.DB, {
    snapshot,
    contentHtml: input.outputs.contentHtml,
    ttlSeconds: input.config.snapshotTtlSeconds,
  });
  const snapshotToken = await mintSnapshotToken(input.env.SERVER_SECRET, {
    id: snapshot.id,
    owner: input.ownerHash,
    exp: expiresAt,
  });
  return { snapshot, snapshotToken };
}

/** Parse and derive all outputs from one DOM parse. */
export function processDocument(
  html: string,
  finalUrl: string,
  encodingDeclared: string | null,
  fetchedAt: string,
): DocumentOutputs {
  const parsed = parseHtml(html);
  if ("error" in parsed) {
    throw new ApiError(parsed.error.code as ErrorCode, "Document too complex or empty.");
  }
  const $ = parsed.root;
  const metadata = extractMetadata($, finalUrl, encodingDeclared);
  const actionMap = buildActionMap($, finalUrl);
  const readable = selectMain($);
  const contentNode = readable.content[0];
  const md = toMarkdown($, contentNode, finalUrl);
  const contentHtml = contentNode ? $.html(contentNode).slice(0, MAX_CONTENT_HTML_BYTES) : "";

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

async function assertRobotsAllowed(url: URL, config: Config, deps: PipelineDeps): Promise<void> {
  const origin = url.origin;
  const path = `${url.pathname}${url.search}`;
  const robots = await fetchRobots(origin, {
    config: { robotsPolicy: config.robotsPolicy },
    path,
    ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
    ...(deps.ssrfCheckFn ? { fetchOptions: { ssrfCheckFn: deps.ssrfCheckFn } } : {}),
  });
  if (!robots.allowed) {
    if (robots.status === "unreachable") {
      throw new ApiError("ROBOTS_UNREACHABLE", "robots.txt unavailable; failing closed.");
    }
    throw new ApiError("ROBOTS_DISALLOWED", "robots.txt disallows this path for EdgeReader.");
  }
}

export async function openUrl(
  rawUrl: string,
  ownerHash: string,
  env: Env,
  deps: PipelineDeps = {},
): Promise<OpenPipelineResult> {
  const config = loadConfig(env);
  const canonical = canonicalize(rawUrl, config.allowSingleLabelHosts);
  if (canonical.error || !canonical.url) {
    throw new ApiError("INVALID_INPUT", canonical.error?.message ?? "Invalid URL.");
  }
  const url = canonical.url;

  await assertRobotsAllowed(url, config, deps);

  const fetched = await fetchPage(url.toString(), {
    ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
    ...(deps.ssrfCheckFn ? { ssrfCheckFn: deps.ssrfCheckFn } : {}),
  });
  if (!fetched.ok) {
    throw new ApiError(
      FETCH_CODE_MAP[fetched.code],
      `Fetch failed: ${fetched.reason ?? fetched.code}`,
    );
  }

  const fetchedAt = new Date().toISOString();
  const outputs = processDocument(
    fetched.body,
    fetched.finalUrl,
    fetched.encodingDeclared,
    fetchedAt,
  );
  return persistSignedSnapshot({
    env,
    config,
    outputs,
    finalUrl: fetched.finalUrl,
    ownerHash,
    ...(deps.now ? { now: deps.now() } : {}),
  });
}
