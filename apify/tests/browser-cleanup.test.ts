import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { describe, expect, it, vi } from "vitest";

const control = vi.hoisted(() => ({
  entered: undefined as (() => void) | undefined,
  release: undefined as (() => void) | undefined,
  onSpawn: undefined as ((child: ChildProcessWithoutNullStreams) => void) | undefined,
  fail: false,
  returnNull: false,
  destroyed: 0,
}));

vi.mock("../src/browser-cgroup", async (original) => ({
  ...await original<typeof import("../src/browser-cgroup")>(),
  createAttemptCgroup: () => ({
    dir: "/test/owned",
    contains: () => true,
    requestKill: () => {},
    oomKilled: () => false,
    destroy: async () => {
      control.destroyed++;
      control.entered?.();
      if (control.fail) throw new Error("simulated teardown failure");
      await new Promise<void>((done) => { control.release = done; });
    },
  }),
  spawnContained: () => {
    if (control.returnNull) return null;
    const child = spawn(process.execPath, ["-e", `
    process.stdin.resume();
    process.stdin.on("end", () => console.log(JSON.stringify({
      version: 1, status: "ok", finalUrl: "https://example.com/", html: "<p>ok</p>"
    })));
    `], { detached: true, stdio: "pipe" });
    control.onSpawn?.(child);
    return child;
  },
}));

import { attemptBrowserRender, browserContainmentHealthy, type BrowserGateConfig } from "../src/browser-adapter";

describe("browser containment cleanup", () => {
  it("handles asynchronous stdin errors and discards later stdout", async () => {
    const gate: BrowserGateConfig = {
      binaryPath: "/unused", allowedHosts: ["example.com"],
      isolation: { mode: "cgroup", root: "/unused", maxMemoryBytes: 128 * 1024 * 1024, maxPids: 64, maxFds: 256, useNamespaces: false },
    };
    const limits = { timeoutMs: 2000, maxResponseBytes: 1024, maxSerializedBytes: 1024,
      robotsSnapshot: { v: 1 as const, origins: [{ origin: "https://example.com", allow: [], disallow: [] }] } };
    const started = new Promise<void>((done) => { control.entered = done; });
    control.onSpawn = (child) => queueMicrotask(() => {
      child.stdin.emit("error", new Error("simulated broken pipe"));
      child.stdout.emit("data", Buffer.alloc(300000));
    });
    const result = attemptBrowserRender("https://example.com/", gate, limits);
    await started;
    control.release?.();
    expect(await result).toMatchObject({ ok: false, code: "INTERNAL" });
    control.onSpawn = undefined;
  });

  it("reports memory allocation errors as a resource limit after cleanup", async () => {
    const gate: BrowserGateConfig = {
      binaryPath: "/unused", allowedHosts: ["example.com"],
      isolation: { mode: "cgroup", root: "/unused", maxMemoryBytes: 128 * 1024 * 1024, maxPids: 64, maxFds: 256, useNamespaces: false },
    };
    const limits = { timeoutMs: 2000, maxResponseBytes: 1024, maxSerializedBytes: 1024,
      robotsSnapshot: { v: 1 as const, origins: [{ origin: "https://example.com", allow: [], disallow: [] }] } };
    const started = new Promise<void>((done) => { control.entered = done; });
    control.onSpawn = (child) => queueMicrotask(() => {
      child.stderr.emit("error", Object.assign(new Error("allocation failed"), { code: "ENOMEM" }));
    });
    const result = attemptBrowserRender("https://example.com/", gate, limits);
    await started;
    control.release?.();
    expect(await result).toMatchObject({ ok: false, code: "RESOURCE_LIMIT_EXCEEDED" });
    control.onSpawn = undefined;
  });

  it("destroys cgroup, releases slot, and settles promise when launcher returns null", async () => {
    const gate: BrowserGateConfig = {
      binaryPath: "/unused", allowedHosts: ["example.com"],
      isolation: { mode: "cgroup", root: "/unused", maxMemoryBytes: 128 * 1024 * 1024, maxPids: 64, maxFds: 256, useNamespaces: false },
    };
    const limits = { timeoutMs: 2000, maxResponseBytes: 1024, maxSerializedBytes: 1024,
      robotsSnapshot: { v: 1 as const, origins: [{ origin: "https://example.com", allow: [], disallow: [] }] } };
    const beforeDestroy = control.destroyed;
    const started = new Promise<void>((done) => { control.entered = done; });
    control.returnNull = true;
    try {
      const result = attemptBrowserRender("https://example.com/", gate, limits);
      await started;
      control.release?.();
      expect(await result).toMatchObject({ ok: false, code: "ISOLATION_UNAVAILABLE" });
      expect(control.destroyed).toBe(beforeDestroy + 1);
      expect(browserContainmentHealthy()).toBe(true);
    } finally {
      control.returnNull = false;
    }
  });

  it("holds the slot until teardown completes and latches on failure", async () => {
    const gate: BrowserGateConfig = {
      binaryPath: "/unused", allowedHosts: ["example.com"],
      isolation: { mode: "cgroup", root: "/unused", maxMemoryBytes: 128 * 1024 * 1024, maxPids: 64, maxFds: 256, useNamespaces: false },
    };
    const limits = { timeoutMs: 2000, maxResponseBytes: 1024, maxSerializedBytes: 1024,
      robotsSnapshot: { v: 1 as const, origins: [{ origin: "https://example.com", allow: [], disallow: [] }] } };
    const started = new Promise<void>((done) => { control.entered = done; });
    const first = attemptBrowserRender("https://example.com/", gate, limits);
    await started;
    expect(await attemptBrowserRender("https://example.com/", gate, limits))
      .toMatchObject({ ok: false, code: "RESOURCE_LIMIT_EXCEEDED" });
    control.release?.();
    expect(await first).toMatchObject({ ok: true });
    control.fail = true;
    expect(await attemptBrowserRender("https://example.com/", gate, limits))
      .toMatchObject({ ok: false, code: "TEARDOWN_FAILED" });
    expect(browserContainmentHealthy()).toBe(false);
    expect(await attemptBrowserRender("https://example.com/", gate, limits))
      .toMatchObject({ ok: false, code: "TEARDOWN_FAILED" });
  });
});
