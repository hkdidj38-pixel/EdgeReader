/**
 * Verify the launcher passes arguments as data and uses a fixed search path.
 * A regular directory exercises the executable handoff without requiring cgroups.
 */
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { spawnContained, spawnHardened, isCapMaskZero, parseHexCapMask, type AttemptCgroup } from "../src/browser-cgroup";

describe("contained launcher", () => {
  it("rejects a relative executable before starting a process", () => {
    const group: AttemptCgroup = {
      dir: "/unused", contains: () => false, requestKill: () => {},
      oomKilled: () => false, destroy: async () => {},
    };
    expect(() => spawnContained(group, "node")).toThrow("absolute path");
  });

  it("ignores inherited PATH and preserves metacharacters as arguments", async () => {
    const dir = mkdtempSync(join(tmpdir(), "edgereader-launch-"));
    const oldPath = process.env.PATH;
    try {
      writeFileSync(join(dir, "cgroup.procs"), "");
      const group: AttemptCgroup = {
        dir, contains: () => false, requestKill: () => {},
        oomKilled: () => false, destroy: async () => {},
      };
      const argument = `$(touch ${join(dir, "injected")})`;
      process.env.PATH = dir;
      const child = spawnContained(group, process.execPath, [
        "-e", "process.stdout.write(JSON.stringify([process.env.PATH, process.argv[1]]))",
        argument,
      ]);
      if (!child) throw new Error("spawnContained returned null");
      let output = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => { output += chunk; });
      child.stdin.end();
      const [code] = await once(child, "close");
      expect(code).toBe(0);
      expect(JSON.parse(output)).toEqual(["/usr/local/bin:/usr/bin:/bin", argument]);
      expect(existsSync(join(dir, "injected"))).toBe(false);
    } finally {
      if (oldPath === undefined) delete process.env.PATH;
      else process.env.PATH = oldPath;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses hexadecimal capability masks accurately", () => {
    expect(parseHexCapMask("0000000000000000")).toBe(0n);
    expect(parseHexCapMask("0")).toBe(0n);
    expect(parseHexCapMask("00000000a80425fb")).toBe(0x00000000a80425fbn);
    expect(parseHexCapMask("0x0")).toBeNull();
    expect(parseHexCapMask("")).toBeNull();
    expect(parseHexCapMask(null)).toBeNull();
    expect(isCapMaskZero("0000000000000000")).toBe(true);
    expect(isCapMaskZero("0000000000000001")).toBe(false);
    expect(isCapMaskZero("not-hex")).toBe(false);
  });

  it("invokes native executables directly with NNP and RLIMIT_NOFILE", async () => {
    const child = spawnHardened("/bin/sh", [
      "-c",
      'grep -E "^(NoNewPrivs|Max open files)" /proc/self/status /proc/self/limits',
    ], { maxFds: 192 });
    if (!child) throw new Error("spawnHardened returned null");
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { output += chunk; });
    child.stdin.end();
    const [code] = await once(child, "close");
    expect(code).toBe(0);
    expect(output).toMatch(/NoNewPrivs:\s+1/);
    expect(output).toMatch(/Max open files\s+192\s+192/);
  });
});
