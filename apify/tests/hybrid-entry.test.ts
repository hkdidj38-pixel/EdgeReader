/**
 * Hybrid entrypoint validation (Phase 3):
 * - validateHybridInput: mode static|hybrid (default hybrid), shared
 *   field/URL/output bounds, static message preserved for the static
 *   profile via validateActorInput.
 * - validateHybridConfig: fail-fast startup checks with the offending
 *   knob named, explicit experimental RSS-only acceptance, strict cgroup
 *   probe (skipped only without cgroup v2), stale-cgroup sweep.
 */
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cgroup2Ready, ensureTestCgroup } from "./helpers/cgroup";
import { HybridConfigError, validateHybridConfig, validateHybridInput } from "../src/hybrid-entry";
import { validateActorInput } from "../src/router";

describe("validateHybridInput", () => {
  const URLS = ["https://example.com/a"];

  it("defaults to hybrid mode and accepts both declared modes", () => {
    expect(validateHybridInput({ urls: URLS })).toMatchObject({ mode: "hybrid", urls: URLS });
    expect(validateHybridInput({ urls: URLS, mode: "hybrid" })).toMatchObject({ mode: "hybrid" });
    expect(validateHybridInput({ urls: URLS, mode: "static" })).toMatchObject({ mode: "static" });
  });

  it("rejects undeclared modes and unknown fields", () => {
    expect(() => validateHybridInput({ urls: URLS, mode: "browser" })).toThrow(
      /Unsupported execution mode/,
    );
    expect(() => validateHybridInput({ urls: URLS, sneaky: true })).toThrow(/Unsupported input field/);
    expect(() => validateHybridInput("nope")).toThrow(/must be an object/);
  });

  it("keeps the shared URL bounds", () => {
    expect(() => validateHybridInput({ urls: [] })).toThrow(/1\.\.100/);
    expect(() => validateHybridInput({ urls: Array.from({ length: 101 }, (_, i) => `https://x.test/${i}`) })).toThrow(
      /1\.\.100/,
    );
  });

  it("the static profile still rejects hybrid mode with the static-only message", () => {
    expect(() => validateActorInput({ urls: URLS, mode: "hybrid" })).toThrow(
      "Unsupported execution mode: static only.",
    );
  });
});

describe("validateHybridConfig", () => {
  const BASE = {
    EDGEREADER_BROWSER_ENABLED: "1",
    EDGEREADER_BROWSER_BINARY: "/bin/true",
    EDGEREADER_BROWSER_ALLOWED_HOSTS: "127.0.0.1",
  };

  it("names the missing knob for each cheap check", async () => {
    await expect(validateHybridConfig({ ...BASE, EDGEREADER_BROWSER_ENABLED: undefined })).rejects.toThrow(
      /EDGEREADER_BROWSER_ENABLED/,
    );
    await expect(validateHybridConfig({ ...BASE, EDGEREADER_BROWSER_BINARY: "/nonexistent/bridge" })).rejects.toThrow(
      /EDGEREADER_BROWSER_BINARY/,
    );
    await expect(
      validateHybridConfig({ ...BASE, EDGEREADER_BROWSER_ALLOWED_HOSTS: "", EDGEREADER_BROWSER_PINNED: undefined }),
    ).rejects.toThrow(/EDGEREADER_BROWSER_ALLOWED_HOSTS/);
    await expect(
      validateHybridConfig({ ...BASE, EDGEREADER_BROWSER_ISOLATION: "rss-only" }),
    ).rejects.toThrow(/EXPERIMENTAL_FIXTURES/);
    await expect(validateHybridConfig({ ...BASE, EDGEREADER_BROWSER_MEMORY_MAX_MIB: "lots" })).rejects.toThrow(
      /isolation configuration is invalid/,
    );
  });

  it("accepts explicitly marked experimental RSS-only isolation (fixture tier)", async () => {
    const gate = await validateHybridConfig({
      ...BASE,
      EDGEREADER_BROWSER_ISOLATION: "rss-only",
      EDGEREADER_BROWSER_EXPERIMENTAL_FIXTURES: "1",
    });
    expect(gate.isolation).toEqual({ mode: "experimental-rss-only" });
    expect(gate.binaryPath).toBe("/bin/true");
  });

  it("rejects a cgroup root outside the cgroup2 mount (probe fails closed)", async () => {
    await expect(
      validateHybridConfig({ ...BASE, EDGEREADER_CGROUP_ROOT: "/tmp/edgereader-not-a-cgroup" }),
    ).rejects.toThrow(/cgroup memory isolation unavailable/);
  });
});

describe.skipIf(!cgroup2Ready())("validateHybridConfig with prepared cgroup root", () => {
  let root = "";
  let dir = "";

  beforeAll(() => {
    root = ensureTestCgroup("hybrid-entry");
    dir = mkdtempSync(join(tmpdir(), "edgereader-hybrid-entry-"));
  });

  afterAll(() => {
    if (dir !== "") rmSync(dir, { recursive: true, force: true });
  });

  it("passes the full containment probe and returns a cgroup gate", async () => {
    const gate = await validateHybridConfig({
      EDGEREADER_BROWSER_ENABLED: "1",
      EDGEREADER_BROWSER_BINARY: "/bin/true",
      EDGEREADER_BROWSER_ALLOWED_HOSTS: "127.0.0.1",
      EDGEREADER_CGROUP_ROOT: root,
      EDGEREADER_BROWSER_MEMORY_MAX_MIB: "128",
    });
    expect(gate.isolation).toEqual({ mode: "cgroup", root, maxMemoryBytes: 128 * 1024 * 1024 });
  });

  it("sweeps stale attempt cgroups left by a crashed run", async () => {
    const stale = join(root, "att-stale-hybrid-entry");
    mkdirSync(stale);
    writeFileSync(join(stale, "memory.max"), String(128 * 1024 * 1024));
    const sleeper = spawn("sleep", ["30"], { stdio: "ignore" });
    writeFileSync(join(stale, "cgroup.procs"), String(sleeper.pid));
    const gate = await validateHybridConfig({
      EDGEREADER_BROWSER_ENABLED: "1",
      EDGEREADER_BROWSER_BINARY: "/bin/true",
      EDGEREADER_BROWSER_ALLOWED_HOSTS: "127.0.0.1",
      EDGEREADER_CGROUP_ROOT: root,
    });
    expect(gate.isolation.mode).toBe("cgroup");
    expect(existsSync(stale)).toBe(false);
    try {
      process.kill(sleeper.pid as number, "SIGKILL");
    } catch {
      /* already swept */
    }
  });

  it("fake binary gate resolution stays hermetic (rss-only marker path)", async () => {
    const bin = join(dir, "fake-bridge");
    writeFileSync(bin, "#!/bin/sh\nexit 0\n");
    chmodSync(bin, 0o755);
    const gate = await validateHybridConfig({
      EDGEREADER_BROWSER_ENABLED: "1",
      EDGEREADER_BROWSER_BINARY: bin,
      EDGEREADER_BROWSER_ALLOWED_HOSTS: "127.0.0.1",
      EDGEREADER_BROWSER_ISOLATION: "rss-only",
      EDGEREADER_BROWSER_EXPERIMENTAL_FIXTURES: "1",
    });
    expect(gate.binaryPath).toBe(bin);
    expect(gate.isolation).toEqual({ mode: "experimental-rss-only" });
  });
});

describe("HybridConfigError", () => {
  it("carries a machine-readable reason", () => {
    const err = new HybridConfigError("EDGEREADER_BROWSER_ENABLED=1 is required for hybrid execution.");
    expect(err.name).toBe("HybridConfigError");
    expect(err.reason).toContain("EDGEREADER_BROWSER_ENABLED");
    expect(err).toBeInstanceOf(Error);
  });
});
