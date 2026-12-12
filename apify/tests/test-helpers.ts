/**
 * Shared fixtures for the apify Node-lane tests: in-memory KV port, web
 * Response -> TransportResponse adapter, and a minimal Snapshot factory.
 * Single source so the storage/server suites do not duplicate each other.
 */
import type { TransportResponse } from "../../src/core/fetcher";
import type { KvPort } from "../src/durable-store";
import type { Snapshot } from "../../src/types/index";

export class MapKvPort implements KvPort {
  readonly map = new Map<string, unknown>();
  failSet = false;
  /** Write the record, then throw (ambiguous write: outcome unknown to caller). */
  failSetAfterWrite = false;
  failDelete = false;
  /** artificial KV write latency (ms) for pending-write tests */
  setDelayMs = 0;
  async *keys(prefix: string): AsyncIterable<string> {
    for (const key of this.map.keys()) {
      if (key.startsWith(prefix)) yield key;
    }
  }
  async get(key: string): Promise<unknown> {
    return this.map.has(key) ? this.map.get(key) : null;
  }
  async set(key: string, value: unknown): Promise<void> {
    if (this.failSet) throw new Error("kv down");
    if (this.setDelayMs > 0) await new Promise((r) => setTimeout(r, this.setDelayMs));
    this.map.set(key, value);
    if (this.failSetAfterWrite) throw new Error("kv write outcome unknown");
  }
  async delete(key: string): Promise<void> {
    if (this.failDelete) throw new Error("kv delete down");
    this.map.delete(key);
  }
}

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
