/**
 * Static batch acceptance against the REAL local Apify SDK storage (no mocked
 * dataset): two identical deterministic runs must store byte-identical items
 * in stable order, one structured outcome per accepted input. Fixture
 * transport/robots are scripted in-memory; dataset writes/reads are the SDK's
 * actual local filesystem storage. No token, no charging APIs.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Actor } from "apify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TransportFn } from "../../src/core/fetcher";
import {
  runStaticBatch,
  validateActorInput,
  type ActorResultItem,
  type RouterDeps,
} from "../src/router";

const NOW = "2026-12-11T00:00:00.000Z";
const A = "http://93.184.216.34";
const B = "http://93.184.216.35";
const ARTICLE =
  '<html lang="en"><head><title>Batch Article</title></head><body><main><h1>Batch Article</h1><p>Deterministic batch paragraph with enough text to read well.</p><a href="/next">Next</a></main></body></html>';
const MALFORMED = "<html><body><p>unclosed<div><span>broken</div></body></html>";

const pages = new Map<string, { status: number; body?: string; location?: string; contentType?: string }>([
  [`${A}/article`, { status: 200, body: ARTICLE, contentType: "text/html" }],
  [`${A}/malformed`, { status: 200, body: MALFORMED, contentType: "text/html" }],
  [`${A}/redir-private`, { status: 302, location: `${B}/secret` }],
  [`${B}/secret`, { status: 200, body: ARTICLE, contentType: "text/html" }],
  [`${A}/doc.pdf`, { status: 200, body: "%PDF fixture", contentType: "application/pdf" }],
]);

const scriptedTransport: TransportFn = async (url) => {
  // Robots retrieval shares this transport (production behavior): answer
  // /robots.txt per origin before consulting the page script.
  if (new URL(url).pathname === "/robots.txt") {
    const origin = new URL(url).origin;
    const res = new Response(
      origin === B ? "User-agent: *\nDisallow: /secret\n" : "User-agent: *\nAllow: /\n",
      { headers: { "content-type": "text/plain" } },
    );
    let cancelled = false;
    return {
      status: res.status,
      headers: res.headers,
      body: res.body,
      async cancel() {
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
  const entry = pages.get(url);
  if (!entry) throw new Error(`fixture: unscripted ${url}`);
  const res = new Response(entry.body ?? "", {
    status: entry.status,
    headers: {
      "content-type": entry.contentType ?? "text/html",
      ...(entry.location ? { location: entry.location } : {}),
    },
  });
  let cancelled = false;
  return {
    status: res.status,
    headers: res.headers,
    body: res.body,
    async cancel() {
      if (cancelled) return;
      cancelled = true;
      try {
        await res.body?.cancel();
      } catch {
        /* ignore */
      }
    },
  };
};

const robotsFetch = (async (url: string | URL) => {
  const origin = new URL(String(url)).origin;
  const body = origin === B ? "User-agent: *\nDisallow: /secret\n" : "User-agent: *\nAllow: /\n";
  return new Response(body, { headers: { "content-type": "text/plain" } });
}) as typeof fetch;

const deps: RouterDeps = {
  transportFn: scriptedTransport,
  fetchFn: robotsFetch,
  ssrfCheckFn: async () => ({ decision: "allow" as const, reason: "fixture", resolved: [] }),
  now: () => NOW,
};

const BATCH_URLS = [
  `${A}/article`,
  `${A}/malformed`,
  `${A}/redir-private`,
  "ftp://example.com/nope",
  `${A}/doc.pdf`,
];

let workdir = "";
let previousCwd = "";

beforeAll(async () => {
  previousCwd = process.cwd();
  workdir = mkdtempSync(join(tmpdir(), "edgereader-actor-"));
  process.chdir(workdir);
  await Actor.init();
});

afterAll(async () => {
  // No Actor.exit() here: it calls process.exit(), which would kill the test
  // runner. All pushData writes above were awaited, so storage is flushed.
  process.chdir(previousCwd);
  rmSync(workdir, { recursive: true, force: true });
});

async function runIntoDataset(datasetName: string): Promise<ActorResultItem[]> {
  const input = validateActorInput({ urls: BATCH_URLS });
  const dataset = await Actor.openDataset(datasetName);
  const emitted: ActorResultItem[] = [];
  await runStaticBatch(input, deps, async (item) => {
    emitted.push(item);
    await dataset.pushData(item);
  });
  const stored = await dataset.getData();
  return stored.items as ActorResultItem[];
}

describe("static batch with real local SDK storage", () => {
  it("runs locally without a token and reads INPUT.json from cwd", async () => {
    expect(Actor.isAtHome()).toBe(false);
    writeFileSync(join(workdir, "INPUT.json"), JSON.stringify({ urls: [`${A}/article`] }));
    const input = await Actor.getInput<{ urls: string[] }>();
    expect(input?.urls).toEqual([`${A}/article`]);
  });

  it("stores one deterministic outcome per input, twice identically", async () => {
    const first = await runIntoDataset("run-a");
    const second = await runIntoDataset("run-b");

    expect(first).toHaveLength(BATCH_URLS.length);
    expect(first.map((i) => i.index)).toEqual([0, 1, 2, 3, 4]);
    expect(first.map((i) => i.requestedUrl)).toEqual(BATCH_URLS);
    expect(first.map((i) => i.status)).toEqual(["ok", "ok", "error", "error", "error"]);
    expect(first[0]?.metadata?.title).toBe("Batch Article");
    expect(first[0]?.markdown).toContain("Deterministic batch paragraph");
    expect(first[2]?.error?.code).toBe("ROBOTS_DISALLOWED");
    expect(first[3]?.error?.code).toBe("INVALID_INPUT");
    expect(first[4]?.error?.code).toBe("UNSUPPORTED_CONTENT_TYPE");
    for (const item of first) {
      expect(item.schemaVersion).toBe(1);
      if (item.status === "error") {
        expect(item.error?.message).toBeTruthy();
        expect(item.markdown).toBeUndefined();
      }
    }
    expect(second).toEqual(first);
  });

  it("never invokes charging APIs from main (unmetered)", () => {
    const mainSource = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
    expect(mainSource).not.toMatch(/\.charge\s*\(/);
    expect(mainSource).not.toMatch(/payPerEvent|chargeResult.*charge/i);
    expect(mainSource).toContain("pushData");
  });
});
