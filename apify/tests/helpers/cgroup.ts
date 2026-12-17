/**
 * Gate 1 cgroup test bootstrap: ensures this test process lives inside a
 * user-owned service cgroup under a per-label root and returns that root.
 *
 * - cgroup v2 with the memory controller ABSENT (e.g. macOS): the calling
 *   suite must skip (reported honestly, never as a pass).
 * - cgroup v2 PRESENT but preparation fails (no sudo, delegation denied):
 *   this helper THROWS — enforcement is unavailable and that is a loud
 *   test failure, not a silent downgrade.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { currentCgroupPath } from "../../src/browser-cgroup";

/** True when this host mounts cgroup v2 exposing the memory controller. */
export function cgroup2Ready(): boolean {
  try {
    return existsSync("/sys/fs/cgroup/cgroup.controllers") && currentCgroupPath() !== null;
  } catch {
    return false;
  }
}

const CGROUP_MOUNT = "/sys/fs/cgroup";
const labels = new Map<string, string>();

/** Filesystem root of the test subtree for `label`, preparing it if needed. */
export function ensureTestCgroup(label: string): string {
  const base = resolve(process.env.EDGEREADER_CGROUP_TEST_BASE ?? join(CGROUP_MOUNT, "edgereader-tests"));
  if (!base.startsWith(`${CGROUP_MOUNT}/`)) {
    throw new Error(`EDGEREADER_CGROUP_TEST_BASE must live under ${CGROUP_MOUNT}: ${base}`);
  }
  const rel = base.slice(CGROUP_MOUNT.length); // "/edgereader-tests"
  const uniqueLabel = labels.get(label) ?? `${label}-${randomUUID()}`;
  labels.set(label, uniqueLabel);
  const expected = `${rel}/${uniqueLabel}/service`;
  if (currentCgroupPath() === expected) return join(base, uniqueLabel);

  if (!cgroup2Ready()) {
    throw new Error("cgroup v2 with the memory controller is required for Gate 1 tests");
  }
  const script = resolve(dirname(fileURLToPath(import.meta.url)), "../../../scripts/prepare-test-cgroup.sh");
  try {
    execFileSync("sudo", ["-n", "bash", script, String(process.pid), uniqueLabel, base], {
      stdio: "pipe",
      encoding: "utf8",
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `cgroup preparation failed (cgroup v2 is present — refusing to skip): ${detail}. ` +
        `Run manually: sudo bash scripts/prepare-test-cgroup.sh ${process.pid} ${label} ${base}`,
    );
  }
  const after = currentCgroupPath();
  if (after !== expected) {
    throw new Error(`cgroup delegation failed: expected ${expected}, got ${after ?? "unknown"}`);
  }
  return join(base, uniqueLabel);
}
