/**
 * Hybrid entrypoint validation (Phase 3):
 * - validateHybridInput: mode static|hybrid (default hybrid), shared
 *   field/URL/output bounds, static message preserved for the static
 *   profile via validateActorInput.
 * - validateHybridConfig: fail-fast startup checks with the offending
 *   knob named, rejection of RSS-only isolation, strict cgroup
 *   probe (skipped only without cgroup v2), and the experimental
 *   hosted-container profile (explicit, outer memory limit required,
 *   launcher/teardown rehearsal, never selected automatically).
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { cgroup2Ready, ensureTestCgroup } from "./helpers/cgroup";
import { HybridConfigError, MIN_HOSTED_CONTAINER_MEMORY_MIB, validateHybridConfig, validateHybridInput } from "../src/hybrid-entry";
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
    ).rejects.toThrow(/strict cgroup isolation/);
    await expect(validateHybridConfig({ ...BASE, EDGEREADER_BROWSER_MEMORY_MAX_MIB: "lots" })).rejects.toThrow(
      /isolation configuration is invalid/,
    );
  });

  it("rejects RSS-only even with the former fixture marker", async () => {
    await expect(validateHybridConfig({ ...BASE, EDGEREADER_BROWSER_ISOLATION: "rss-only",
      EDGEREADER_BROWSER_EXPERIMENTAL_FIXTURES: "1" })).rejects.toThrow(/strict cgroup isolation/);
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
    expect(gate.isolation).toEqual({
      mode: "cgroup",
      root,
      maxMemoryBytes: 128 * 1024 * 1024,
      maxPids: 64,
      maxFds: 256,
      useNamespaces: false,
    });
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

const HOSTED_BASE = {
  EDGEREADER_BROWSER_ENABLED: "1",
  EDGEREADER_BROWSER_BINARY: "/bin/true",
  EDGEREADER_BROWSER_ALLOWED_HOSTS: "127.0.0.1",
};
const HOSTED_UNDECLARED = { ...HOSTED_BASE, EDGEREADER_BROWSER_ISOLATION: "hosted-container" };
const HOSTED = { ...HOSTED_UNDECLARED, EDGEREADER_BROWSER_HOSTED_MEMORY_LIMIT_MIB: "512" };
const NO_OUTER_LIMIT = { detectOuterMemoryLimit: () => null };
const OUTER_512 = { detectOuterMemoryLimit: () => ({ bytes: 512 * 1024 * 1024, source: "cgroup-v2" as const }) };

describe("validateHybridConfig: experimental hosted-container profile", () => {
  const MIB = 1024 * 1024;
  type Event = Record<string, unknown>;
  const events = (spy: { mock: { calls: unknown[][] } }): Event[] =>
    spy.mock.calls.map((call) => JSON.parse(String(call[0])) as Event);

  it("starts explicitly without any nested cgroup delegation (no cgroup probe involved)", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const gate = await validateHybridConfig(HOSTED, NO_OUTER_LIMIT);
      expect(gate.isolation).toEqual({ mode: "hosted-container", maxFds: 256, useNamespaces: false, rssMonitorBytes: null });
      expect(gate.binaryPath).toBe("/bin/true");
      expect(gate.allowedHosts).toEqual(["127.0.0.1"]);
      // A declared limit is reported as an operator declaration: nothing was detected.
      expect(events(log)).toContainEqual(expect.objectContaining({
        event: "hybrid-hosted-container",
        classification: "experimental",
        outerMemoryLimitBytes: 512 * MIB,
        outerMemoryLimitSource: "declared",
        outerMemoryLimitDetectedBytes: null,
        outerMemoryLimitDeclaredBytes: 512 * MIB,
      }));
      expect(events(log).some((e) => e.outerMemoryLimitSource === "cgroup-v1" || e.outerMemoryLimitSource === "cgroup-v2")).toBe(false);
    } finally {
      log.mockRestore();
    }
  });

  it("accepts a detected outer container limit and records it as detected", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const gate = await validateHybridConfig(HOSTED_UNDECLARED, OUTER_512);
      expect(gate.isolation.mode).toBe("hosted-container");
      expect(events(log)).toContainEqual(expect.objectContaining({
        event: "hybrid-hosted-container",
        outerMemoryLimitSource: "cgroup-v2",
        outerMemoryLimitDetectedBytes: 512 * MIB,
        outerMemoryLimitDeclaredBytes: null,
      }));
    } finally {
      log.mockRestore();
    }
  });

  it("fails closed when no outer container memory limit is detected or declared", async () => {
    await expect(validateHybridConfig(HOSTED_UNDECLARED, NO_OUTER_LIMIT)).rejects.toThrow(/EDGEREADER_BROWSER_HOSTED_MEMORY_LIMIT_MIB/);
    await expect(validateHybridConfig(HOSTED_UNDECLARED, NO_OUTER_LIMIT)).rejects.toThrow(/operator declaration, not a kernel-verified limit/);
  });

  it("requires at least 512 MiB (measured for this profile), not the 256 MiB Actor minimum", async () => {
    await expect(validateHybridConfig({ ...HOSTED, EDGEREADER_BROWSER_HOSTED_MEMORY_LIMIT_MIB: "128" }, NO_OUTER_LIMIT))
      .rejects.toThrow(/at least 512 MiB/);
    await expect(validateHybridConfig({ ...HOSTED, EDGEREADER_BROWSER_HOSTED_MEMORY_LIMIT_MIB: "256" }, NO_OUTER_LIMIT))
      .rejects.toThrow(/at least 512 MiB/);
    await expect(validateHybridConfig({ ...HOSTED, EDGEREADER_BROWSER_HOSTED_MEMORY_LIMIT_MIB: "lots" }, NO_OUTER_LIMIT))
      .rejects.toThrow(/EDGEREADER_BROWSER_HOSTED_MEMORY_LIMIT_MIB/);
    for (const source of ["cgroup-v1", "cgroup-v2"] as const) {
      await expect(
        validateHybridConfig(HOSTED_UNDECLARED, { detectOuterMemoryLimit: () => ({ bytes: 256 * MIB, source }) }),
      ).rejects.toThrow(/at least 512 MiB/);
    }
    expect(MIN_HOSTED_CONTAINER_MEMORY_MIB).toBe(512);
    const minimum = await validateHybridConfig(HOSTED, NO_OUTER_LIMIT);
    expect(minimum.isolation.mode).toBe("hosted-container");
  });

  it("never presents a declared limit as a kernel-detected one; the smaller of declared and detected applies", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // Declared 512 MiB while the kernel reports 1 GiB: the declaration binds and is
      // labelled "declared"; the detected value is reported separately and never adopted.
      await validateHybridConfig(HOSTED, { detectOuterMemoryLimit: () => ({ bytes: 1024 * MIB, source: "cgroup-v2" }) });
      expect(events(log)).toContainEqual(expect.objectContaining({
        outerMemoryLimitBytes: 512 * MIB, outerMemoryLimitSource: "declared",
        outerMemoryLimitDetectedBytes: 1024 * MIB, outerMemoryLimitDeclaredBytes: 512 * MIB,
      }));
      expect(events(error)).toContainEqual(expect.objectContaining({
        event: "hybrid-hosted-limit-mismatch", declaredBytes: 512 * MIB, detectedBytes: 1024 * MIB, inForceBytes: 512 * MIB,
      }));
      log.mockClear();
      error.mockClear();
      // Declared 1 GiB while the kernel reports 512 MiB: the kernel limit binds and keeps
      // its detected label; the operator's overestimate is surfaced, not trusted.
      await validateHybridConfig(
        { ...HOSTED, EDGEREADER_BROWSER_HOSTED_MEMORY_LIMIT_MIB: "1024" },
        { detectOuterMemoryLimit: () => ({ bytes: 512 * MIB, source: "cgroup-v1" }) },
      );
      expect(events(log)).toContainEqual(expect.objectContaining({
        outerMemoryLimitBytes: 512 * MIB, outerMemoryLimitSource: "cgroup-v1",
        outerMemoryLimitDetectedBytes: 512 * MIB, outerMemoryLimitDeclaredBytes: 1024 * MIB,
      }));
      expect(events(error)).toContainEqual(expect.objectContaining({
        event: "hybrid-hosted-limit-mismatch", declaredBytes: 1024 * MIB, detectedBytes: 512 * MIB, inForceBytes: 512 * MIB,
      }));
      log.mockClear();
      error.mockClear();
      // Agreement: no mismatch, and the kernel-detected label is the one reported.
      await validateHybridConfig(HOSTED, OUTER_512);
      expect(events(log)).toContainEqual(expect.objectContaining({
        outerMemoryLimitBytes: 512 * MIB, outerMemoryLimitSource: "cgroup-v2",
      }));
      expect(events(error).some((e) => e.event === "hybrid-hosted-limit-mismatch")).toBe(false);
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  });

  it("rejects unknown isolation values by name and never changes the profile automatically", async () => {
    for (const value of ["rss-only", "hosted", "container", "auto", "test-process-group"]) {
      await expect(validateHybridConfig({ ...HOSTED_BASE, EDGEREADER_BROWSER_ISOLATION: value }), value).rejects.toThrow(
        /EDGEREADER_BROWSER_ISOLATION.*never changed automatically/,
      );
    }
  });

  it("rejects cgroup-only knobs in hosted-container mode instead of ignoring them", async () => {
    for (const knob of [
      { EDGEREADER_CGROUP_ROOT: "/sys/fs/cgroup/edgereader-browser" },
      { EDGEREADER_BROWSER_MEMORY_MAX_MIB: "256" },
      { EDGEREADER_BROWSER_MAX_PIDS: "64" },
    ]) {
      await expect(validateHybridConfig({ ...HOSTED, ...knob }, NO_OUTER_LIMIT)).rejects.toThrow(
        /isolation configuration is invalid.*EDGEREADER_CGROUP_ROOT, EDGEREADER_BROWSER_MEMORY_MAX_MIB and EDGEREADER_BROWSER_MAX_PIDS/s,
      );
    }
  });

  it("does not downgrade: the strict cgroup profile fails closed on a host without delegation", async () => {
    if (existsSync("/sys/fs/cgroup/cgroup.controllers") && existsSync("/sys/fs/cgroup/edgereader-browser/cgroup.procs")) return;
    await expect(validateHybridConfig({ ...HOSTED_BASE, EDGEREADER_BROWSER_ISOLATION: "cgroup" })).rejects.toThrow(
      /cgroup memory isolation unavailable/,
    );
    await expect(validateHybridConfig(HOSTED_BASE)).rejects.toThrow(/cgroup memory isolation unavailable/);
  });

  it("fails closed when the hardened launcher or process-group teardown cannot be verified", async () => {
    vi.doMock("../src/browser-cgroup", async (original) => {
      const actual = await original<typeof import("../src/browser-cgroup")>();
      return { ...actual, spawnHardened: () => null };
    });
    try {
      vi.resetModules();
      const entry = await import("../src/hybrid-entry");
      await expect(entry.validateHybridConfig(HOSTED, NO_OUTER_LIMIT)).rejects.toThrow(/hosted-container isolation unavailable/);
    } finally {
      vi.doUnmock("../src/browser-cgroup");
      vi.resetModules();
    }
  });
});
