/**
 * Shared fixtures for the apify Node-lane tests: web Response ->
 * TransportResponse adapter and a minimal Snapshot factory. Single source
 * so the storage/server suites do not duplicate each other. (The former
 * in-memory KV port was removed with the KV durable store; the supported
 * runtime persists snapshots only in local SQLite.)
 */
import type { TransportResponse } from "../../src/core/fetcher";
import type { Snapshot } from "../../src/types/index";

/** Adapt a fetch Response to the raw transport port (streaming cancel). */
export function webResponseToTransport(res: Response): TransportResponse {
  let cancelled = false;
  return {
    status: res.status,
    headers: res.headers,
    body: res.body,
    async cancel(): Promise<void> {
      if (cancelled) return;
      cancelled = true;
      try {
        await res.body?.cancel();
      } catch {
        /* ignore */
      }
    },
  };
}

export function makeSnapshot(id: string, ownerHash: string, url = "http://93.184.216.34/article"): Snapshot {
  const now = new Date().toISOString();
  return {
    id,
    owner_hash: ownerHash,
    source_url: url,
    fetched_at: now,
    expires_at: new Date(Date.now() + 900_000).toISOString(),
    markdown: "md",
    metadata: { trust_level: "untrusted", source_url: url, encoding_used: "utf-8" },
    actions: [],
    limitations: [],
    truncated: false,
  };
}
