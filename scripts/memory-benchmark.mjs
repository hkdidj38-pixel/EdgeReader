// SPDX-License-Identifier: Elastic-2.0
// Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
// S4.1 memory benchmark (diagnostic only; not part of any production build).
//
// Parent mode spawns one fresh Node process per cell and aggregates:
//   node scripts/memory-benchmark.mjs
// Child mode (env BENCH_CHILD=1) runs one fixture/batch through the Actor
// router with a scripted in-memory transport and prints one JSON line with
// VmHWM peak RSS, heap stats, and per-item latency p50/p95.
//
// Profiles: "actor" = router ACTOR_FETCH_LIMITS (1 MiB/1 MiB, the production
// default); "worker" = Worker limits injected explicitly for comparison.
// Tuned cells spawn with NODE_OPTIONS=--max-old-space-size=128
// --max-semi-space-size=4 and MALLOC_ARENA_MAX=2 (the Dockerfile runtime env).
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { gzipSync } from "node:zlib";

const FIXTURES = {
  small: () => `<html><body><main>${"<p>word word word</p>".repeat(2)}</main></body></html>`,
  medium: () => `<html><body><main>${`<p>${"word ".repeat(50)}</p>`.repeat(200)}</main></body></html>`,
  large: () => `<html><body><main>${`<p>${"word ".repeat(200)}</p>`.repeat(400)}</main></body></html>`,
  cap1m: () => `<html><body><main>${`<p>${"word ".repeat(200)}</p>`.repeat(1000)}</main></body></html>`,
  xlarge: () => `<html><body><main>${`<p>${"word ".repeat(200)}</p>`.repeat(2000)}</main></body></html>`,
  dense: () => {
    let s = "<html><body><main>";
    for (let i = 0; i < 6000; i++) s += `<div><span>${i}</span><b>x</b></div>`;
    return s + "</main></body></html>";
  },
  deep: () => {
    let open = "";
    let close = "";
    for (let i = 0; i < 400; i++) {
      open += "<div>";
      close += "</div>";
    }
    return `<html><body><main>${open}<p>deep text</p>${close}</main></body></html>`;
  },
  unicode: () => `<html><body><main>${`<p>${"日本語テキスト😀é ".repeat(40)}</p>`.repeat(400)}</main></body></html>`,
  malformed: () => "<html><body><p>unclosed<div><span>broken<table><tr><td>cell</td></tr></table></body></html>",
  "gzip-cap1m": () => `<html><body><main>${`<p>${"word ".repeat(200)}</p>`.repeat(1000)}</main></body></html>`,
};

function vmHwmKiB() {
  const m = /VmHWM:\s+(\d+) kB/.exec(readFileSync("/proc/self/status", "utf8"));
  return m ? Number(m[1]) : -1;
}

async function runChild() {
  registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL && specifier.startsWith(".") && !/\.[a-z]+$/i.test(specifier)) {
        const candidate = new URL(specifier + ".ts", context.parentURL);
        if (existsSync(candidate)) return next(candidate.href, context);
      }
      return next(specifier, context);
    },
  });
  const fixture = process.env.BENCH_FIXTURE ?? "cap1m";
  const batch = Number(process.env.BENCH_BATCH ?? "10");
  const profile = process.env.BENCH_PROFILE ?? "actor";
  const gzipped = fixture.startsWith("gzip-");
  const html = FIXTURES[fixture]();
  const bodyBytes = gzipped ? gzipSync(Buffer.from(html, "utf8")) : Buffer.from(html, "utf8");

  const { runStaticBatch, validateActorInput } = await import(
    new URL("../apify/src/router.ts", import.meta.url)
  );
  const { createNodeBodyDecoder } = await import(
    new URL("../apify/src/node-http-transport.ts", import.meta.url)
  );
  const transport = async (url) => {
    const isRobots = new URL(url).pathname.endsWith("/robots.txt");
    // Deliver the body in 16 KiB chunks, representative of socket reads (a
    // single-chunk in-memory Response would understate decoder churn).
    const chunked = new ReadableStream({
      start(controller) {
        if (isRobots) {
          controller.enqueue(Buffer.from("User-agent: *\nAllow: /\n"));
        } else {
          for (let off = 0; off < bodyBytes.length; off += 16384) {
            controller.enqueue(bodyBytes.subarray(off, off + 16384));
          }
        }
        controller.close();
      },
    });
    const res = new Response(chunked, {
      headers: {
        "content-type": isRobots ? "text/plain" : "text/html; charset=utf-8",
        ...(!isRobots && gzipped ? { "content-encoding": "gzip" } : {}),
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
  const urls = Array.from({ length: batch }, (_, i) => `http://93.184.216.34/${fixture}-${i}`);
  const latencies = [];
  let ok = 0;
  let errors = 0;
  let outputBytes = 0;
  let last = performance.now();
  const deps = {
    transportFn: transport,
    decodeBody: createNodeBodyDecoder(),
    now: () => "2026-12-11T00:00:00.000Z",
    ...(profile === "worker"
      ? { fetchLimits: { maxCompressedBytes: 2 * 1024 * 1024, maxDecompressedBytes: 3 * 1024 * 1024 } }
      : {}),
  };
  await runStaticBatch(validateActorInput({ urls }), deps, (item) => {
    const now = performance.now();
    latencies.push(now - last);
    last = now;
    if (item.status === "ok") {
      ok++;
      outputBytes += (item.markdown ?? "").length;
    } else {
      errors++;
    }
  });
  latencies.sort((a, b) => a - b);
  const pick = (q) => (latencies.length ? Math.round(latencies[Math.min(latencies.length - 1, Math.floor(q * latencies.length))]) : 0);
  const mu = process.memoryUsage();
  console.log(
    JSON.stringify({
      fixture,
      batch,
      profile,
      tuned: process.env.BENCH_TUNED ?? "0",
      htmlBytes: Buffer.byteLength(html),
      bodyBytes: bodyBytes.length,
      ok,
      errors,
      outputBytes,
      vmHwmMiB: +(vmHwmKiB() / 1024).toFixed(1),
      heapUsedMiB: +(mu.heapUsed / 1048576).toFixed(1),
      heapTotalMiB: +(mu.heapTotal / 1048576).toFixed(1),
      externalMiB: +(mu.external / 1048576).toFixed(1),
      arrayBuffersMiB: +(mu.arrayBuffers / 1048576).toFixed(1),
      p50ms: pick(0.5),
      p95ms: pick(0.95),
    }),
  );
}

function runParent() {
  const cells = [];
  for (const fixture of ["small", "medium", "large", "cap1m", "xlarge", "dense", "deep", "unicode", "malformed", "gzip-cap1m"]) {
    cells.push({ fixture, batch: 10, profile: "actor", tuned: "1" });
  }
  cells.push({ fixture: "cap1m", batch: 1, profile: "actor", tuned: "1" });
  cells.push({ fixture: "cap1m", batch: 100, profile: "actor", tuned: "1" });
  cells.push({ fixture: "xlarge", batch: 10, profile: "worker", tuned: "0" });
  cells.push({ fixture: "xlarge", batch: 10, profile: "actor", tuned: "1" });

  const rows = [];
  for (const cell of cells) {
    const env = {
      ...process.env,
      BENCH_CHILD: "1",
      BENCH_FIXTURE: cell.fixture,
      BENCH_BATCH: String(cell.batch),
      BENCH_PROFILE: cell.profile,
      BENCH_TUNED: cell.tuned,
    };
    if (cell.tuned === "1") {
      env.NODE_OPTIONS = "--max-old-space-size=128 --max-semi-space-size=4";
      env.MALLOC_ARENA_MAX = "2";
    } else {
      delete env.NODE_OPTIONS;
      delete env.MALLOC_ARENA_MAX;
    }
    const res = spawnSync(process.execPath, [new URL(import.meta.url).pathname], {
      env,
      encoding: "utf8",
      timeout: 120_000,
    });
    const line = (res.stdout ?? "").trim().split("\n").filter(Boolean).pop();
    if (res.status !== 0 || !line) {
      rows.push({ ...cell, error: `child exit ${res.status}`, stderr: (res.stderr ?? "").slice(-500) });
      continue;
    }
    rows.push(JSON.parse(line));
  }
  for (const r of rows) {
    if (r.error) {
      console.log(`ERROR ${r.fixture} batch=${r.batch} profile=${r.profile} tuned=${r.tuned}: ${r.error}`);
    } else {
      console.log(
        `${r.fixture.padEnd(12)} batch=${String(r.batch).padStart(3)} profile=${r.profile.padEnd(6)} tuned=${r.tuned} ok=${r.ok} err=${r.errors} VmHWM=${r.vmHwmMiB}MiB heapUsed=${r.heapUsedMiB} heapTotal=${r.heapTotalMiB} ext=${r.externalMiB} p50=${r.p50ms}ms p95=${r.p95ms}ms html=${r.htmlBytes}B`,
      );
    }
  }
  console.log(JSON.stringify({ node: process.version, rows }));
}

if (process.env.BENCH_CHILD === "1") {
  await runChild();
} else {
  runParent();
}
