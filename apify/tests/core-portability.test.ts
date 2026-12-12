/**
 * Core portability: the Actor router must reuse src/core/document.ts outputs
 * verbatim (no duplicated extraction), and Actor input validation must reject
 * anything outside the bounded static contract before any network use.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { processDocument } from "../../src/core/document";
import type { TransportFn } from "../../src/core/fetcher";
import {
  ActorInputError,
  OUTPUT_FIELDS,
  processUrl,
  validateActorInput,
} from "../src/router";

const NOW = "2026-12-11T00:00:00.000Z";
const ARTICLE_URL = "http://93.184.216.34/article";
const ARTICLE_HTML =
  '<html lang="en"><head><title>Example Article</title></head><body><main><h1>Example Article</h1><p>Hello <strong>world</strong>. This is a readable paragraph with enough text to be content.</p><p><a href="/next-page">Next page</a></p></main></body></html>';

function fakeTransport(html: string): TransportFn {
  return async (url) => {
    // Robots retrieval shares this transport: answer /robots.txt explicitly.
    if (new URL(url).pathname === "/robots.txt") {
      const res = new Response("User-agent: *\nAllow: /\n", {
        headers: { "content-type": "text/plain" },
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
    }
    const res = new Response(html, {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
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
}

const allowRobotsFetch = (async () =>
  new Response("User-agent: *\nAllow: /\n", {
    headers: { "content-type": "text/plain" },
  })) as typeof fetch;

describe("core portability", () => {
  it("router outputs equal processDocument outputs for the same HTML", async () => {
    const expected = processDocument(ARTICLE_HTML, ARTICLE_URL, "utf-8", NOW);
    const item = await processUrl(ARTICLE_URL, 0, [...OUTPUT_FIELDS], {
      transportFn: fakeTransport(ARTICLE_HTML),
      fetchFn: allowRobotsFetch,
      now: () => NOW,
    });
    expect(item.schemaVersion).toBe(1);
    expect(item.status).toBe("ok");
    expect(item.finalUrl).toBe(ARTICLE_URL);
    expect(item.markdown).toBe(expected.markdown);
    expect(item.metadata).toEqual(expected.metadata);
    expect(item.actions).toEqual(expected.actions);
    expect(item.limitations).toEqual(expected.limitations);
    expect(item.truncated).toBe(expected.truncated);
  });

  it("preserves LOW_CONFIDENCE as a limitation only", async () => {
    const item = await processUrl(ARTICLE_URL, 3, [...OUTPUT_FIELDS], {
      transportFn: fakeTransport("<html><body><p>Short text.</p></body></html>"),
      fetchFn: allowRobotsFetch,
      now: () => NOW,
    });
    expect(item.status).toBe("ok");
    expect(item.index).toBe(3);
    expect(item.limitations).toEqual([
      { code: "LOW_CONFIDENCE", message: "Low main-content confidence; using fallback extraction." },
    ]);
  });

  it("outputFields gates payload fields but keeps contract fields", async () => {
    const item = await processUrl(ARTICLE_URL, 0, ["metadata"], {
      transportFn: fakeTransport(ARTICLE_HTML),
      fetchFn: allowRobotsFetch,
      now: () => NOW,
    });
    expect(item.status).toBe("ok");
    expect(item.markdown).toBeUndefined();
    expect(item.actions).toBeUndefined();
    expect(item.metadata?.title).toBe("Example Article");
    expect(item.limitations).toBeDefined();
    expect(item.truncated).toBe(false);
  });
});

describe("input validation", () => {
  it("accepts a minimal static batch and fills defaults", () => {
    const input = validateActorInput({ urls: ["https://example.com/a"] });
    expect(input.mode).toBe("static");
    expect(input.outputFields).toEqual([...OUTPUT_FIELDS]);
    expect(input.urls).toEqual(["https://example.com/a"]);
  });

  it.each([
    ["browser mode", { urls: ["https://example.com/"], mode: "browser" }],
    ["hybrid mode", { urls: ["https://example.com/"], mode: "hybrid" }],
    ["custom headers", { urls: ["https://example.com/"], headers: { Cookie: "x" } }],
    ["policy override", { urls: ["https://example.com/"], robotsPolicy: "fail_open_on_unreachable" }],
    ["limit override", { urls: ["https://example.com/"], timeoutMs: 1 }],
    ["empty batch", { urls: [] }],
    ["oversized batch", { urls: Array.from({ length: 101 }, () => "https://example.com/") }],
    ["non-string url", { urls: [42] }],
    ["unknown output field", { urls: ["https://example.com/"], outputFields: ["cookies"] }],
    ["duplicate output field", { urls: ["https://example.com/"], outputFields: ["markdown", "markdown"] }],
    ["non-object input", "https://example.com/"],
  ])("rejects %s", (_name, raw) => {
    expect(() => validateActorInput(raw)).toThrowError(ActorInputError);
  });

  it("actor/input schemas declare the same bounded contract", () => {
    const actor = JSON.parse(
      readFileSync(new URL("../.actor/actor.json", import.meta.url), "utf8"),
    ) as {
      name: string;
      version: string;
      actorSpecification: number;
      defaultMemoryMbytes: number;
      minMemoryMbytes: number;
      maxMemoryMbytes: number;
      dockerContextDir: string;
      storages: { dataset: string };
    };
    expect(actor.actorSpecification).toBe(1);
    expect(actor.name).toBe("edgereader-static");
    expect(actor.version).toMatch(/^\d+\.\d+$/);
    expect(actor.defaultMemoryMbytes).toBe(256);
    expect(actor.minMemoryMbytes).toBe(256);
    expect(actor.maxMemoryMbytes).toBe(256);
    expect(actor.dockerContextDir).toBe("..");
    expect(actor.storages.dataset).toBe("./dataset_schema.json");
    const schema = JSON.parse(
      readFileSync(new URL("../.actor/input_schema.json", import.meta.url), "utf8"),
    ) as {
      additionalProperties: boolean;
      properties: {
        urls: { maxItems: number; minItems: number };
        mode: { enum: string[] };
      };
    };
    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties.urls.maxItems).toBe(100);
    expect(schema.properties.urls.minItems).toBe(1);
    expect(schema.properties.mode.enum).toEqual(["static"]);
  });
});
