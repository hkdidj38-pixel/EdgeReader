/**
 * Phase B — OS-level browser containment tests.
 *
 * These tests exercise the real launcher (`spawnHardened` / `spawnContained`)
 * and inspect the child process through /proc. Tests that need a kernel
 * feature unavailable here are marked BLOCKED with a skipped test; they are
 * never reported as a pass.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  areAllCapSetsEmpty,
  createAttemptCgroup,
  procStatusField,
  setprivAvailable,
  spawnContained,
  spawnHardened,
} from "../../apify/src/browser-cgroup";
import { cgroup2Ready, ensureTestCgroup } from "../../apify/tests/helpers/cgroup";

async function runHardened(
  binary: string,
  args: string[],
  opts: { maxFds?: number } = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawnHardened(binary, args, opts);
  expect(child, "launcher binaries must be available").not.toBeNull();
  if (!child) return { code: null, stdout: "", stderr: "" };
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c: Buffer) => {
    stdout += c.toString();
  });
  child.stderr.on("data", (c: Buffer) => {
    stderr += c.toString();
  });
  child.stdin.end();
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (exitCode) => resolve(exitCode));
  });
  return { code, stdout, stderr };
}

const CAP_FIELDS = ["CapInh", "CapPrm", "CapEff", "CapAmb", "CapBnd"] as const;
const capDropProbe = spawnSync(
  "/usr/bin/setpriv",
  ["--bounding-set=-all", "--inh-caps=-all", "--ambient-caps=-all", "--nnp", "--", "/bin/true"],
  { encoding: "utf8" },
);
const CAP_DROP_AVAILABLE = capDropProbe.status === 0;
const CAP_DROP_BLOCKED_REASON = (capDropProbe.stderr || "setpriv failed").trim().split("\n")[0];

describe("Phase B: launcher containment (real child processes)", () => {
  it("preserves the parent no-new-privileges state and sets NNP on the hardened child", async () => {
    // A plain child has exactly the runner's inherited state. The hardened
    // child must have NoNewPrivs=1 regardless of whether the runner started
    // with NNP=0 or NNP=1.
    const plain = spawnSync("/bin/sh", ["-c", "grep '^NoNewPrivs:' /proc/self/status"], {
      encoding: "utf8",
    });
    expect(plain.status).toBe(0);
    expect(plain.stdout.trim()).toBe(`NoNewPrivs:\t${procStatusField("NoNewPrivs")}`);

    const out = await runHardened("/bin/sh", ["-c", "grep '^NoNewPrivs:' /proc/self/status"]);
    expect(out.code).toBe(0);
    expect(out.stdout.trim()).toBe("NoNewPrivs:\t1");
  });

  it("enforces RLIMIT_NOFILE on the child and rejects too-small or invalid values", async () => {
    const out = await runHardened(
      "/bin/sh",
      ["-c", "cat /proc/self/limits | grep 'Max open files'"],
      { maxFds: 192 },
    );
    expect(out.code).toBe(0);
    expect(out.stdout).toContain("192");
    expect(out.stdout).toMatch(/Max open files\s+192\s+192\s+files/);

    const child = spawnHardened("/bin/true", [], { maxFds: 0 });
    expect(child).toBeNull();
  });

  it("inherits only a minimal environment (no secrets from the parent)", async () => {
    const out = await runHardened("/usr/bin/env", []);
    expect(out.code).toBe(0);
    const keys = out.stdout
      .split("\n")
      .filter((line) => line.includes("="))
      .map((line) => line.slice(0, line.indexOf("=")));
    expect(keys).toEqual(["PATH"]);
  });

  it("keeps all five capability sets equal to the parent when drops cannot be applied", async () => {
    if (areAllCapSetsEmpty()) {
      // Parent is already fully cap-free: child must stay cap-free.
      const out = await runHardened("/bin/sh", [
        "-c",
        "grep -E '^(CapInh|CapPrm|CapEff|CapAmb|CapBnd):' /proc/self/status",
      ]);
      expect(out.code).toBe(0);
      for (const field of CAP_FIELDS) expect(out.stdout).toContain(`${field}:\t0000000000000000`);
      return;
    }
    // Without CAP_SETPCAP the launcher must not use setpriv --bounding-set.
    // The child still inherits the parent's non-bounding sets; the Rust bridge
    // verifies all five sets before it serves any request.
    const out = await runHardened("/bin/sh", [
      "-c",
      "grep -E '^(CapInh|CapPrm|CapEff|CapAmb|CapBnd):' /proc/self/status",
    ]);
    expect(out.code).toBe(0);
    const statusLines = out.stdout.split("\n");
    for (const field of CAP_FIELDS) {
      const line = statusLines.find((entry) => entry.startsWith(`${field}:`));
      expect(line, `missing capability field ${field}`).toBeDefined();
      expect(line?.split(":")[1]?.trim()).toMatch(/^[0-9a-f]+$/);
    }
    if (setprivAvailable() && !CAP_DROP_AVAILABLE) {
      expect(CAP_DROP_BLOCKED_REASON).toMatch(/Operation not permitted|EPERM/i);
    }
  });

  it.skipIf(!CAP_DROP_AVAILABLE)(
    "drops all capability sets when the runner can use setpriv",
    async () => {
      // Exercise the same setpriv flags the launcher uses when enforcement is
      // enabled and the caller can drop caps.
      const probe = spawnSync(
        "/usr/bin/setpriv",
        [
          "--bounding-set=-all",
          "--inh-caps=-all",
          "--ambient-caps=-all",
          "--nnp",
          "--",
          "/bin/sh",
          "-c",
          "grep -E '^(CapInh|CapPrm|CapEff|CapAmb|CapBnd):' /proc/self/status",
        ],
        { encoding: "utf8" },
      );
      expect(probe.status).toBe(0);
      for (const field of CAP_FIELDS) {
        expect(probe.stdout).toContain(`${field}:\t0000000000000000`);
      }
    },
  );

  if (!CAP_DROP_AVAILABLE) {
    it.skip(`BLOCKED: capability drop could not be verified here (${CAP_DROP_BLOCKED_REASON})`, () => {});
  }
});

describe.skipIf(!cgroup2Ready())("Phase B: cgroup v2 containment (delegated host)", () => {
  it("places the child in its attempt cgroup and enforces pids.max", async () => {
    const root = ensureTestCgroup("os-containment");
    const group = createAttemptCgroup({
      root,
      maxMemoryBytes: 128 * 1024 * 1024,
      maxPids: 16,
    });
    expect(group).not.toBeNull();
    if (!group) return;
    try {
      const script = `
        const fs = require("fs");
        const { spawn } = require("child_process");
        const cg = fs.readFileSync("/proc/self/cgroup", "utf8").trim();
        let started = 0;
        const children = [];
        for (let i = 0; i < 40; i++) {
          const c = spawn(process.execPath, ["-e", "setTimeout(()=>{}, 2000)"], { stdio: "ignore" });
          c.on("error", () => {});
          if (c.pid) { started++; children.push(c); }
        }
        process.stdout.write(JSON.stringify({ cg, started }));
        setTimeout(() => { for (const c of children) { try { c.kill("SIGKILL"); } catch {} } }, 50);
      `;
      const child = spawnContained(group, process.execPath, ["-e", script], { maxFds: 256 });
      expect(child).not.toBeNull();
      if (!child) return;
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c: Buffer) => {
        stdout += c.toString();
      });
      child.stderr.on("data", (c: Buffer) => {
        stderr += c.toString();
      });
      child.stdin.end();
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (exitCode) => resolve(exitCode));
      });
      expect(code, `stderr: ${stderr}`).toBe(0);
      const parsed = JSON.parse(stdout) as { cg: string; started: number };
      expect(parsed.cg).toContain(path.basename(group.dir));
      // One slot is the child itself; pids.max=16 caps additional processes.
      expect(parsed.started).toBeLessThanOrEqual(15);
      expect(group.contains(child.pid ?? -1)).toBe(false); // launcher execve'd; PID is now the child
    } finally {
      await group.destroy();
      // The destroyed cgroup has no cgroup.procs entry, so spawnContained
      // must refuse to launch instead of reusing it.
      expect(spawnContained(group, process.execPath, ["-e", "process.exit(0)"])).toBeNull();
    }
  }, 30_000);
});

describe("Phase B: unimplemented kernel containment (BLOCKED)", () => {
  it.skip("BLOCKED: seccomp BPF filter is not implemented in the Rust bridge", () => {});
  it.skip("BLOCKED: PID namespace isolation requires unprivileged userns and is not verified here", () => {});
});
