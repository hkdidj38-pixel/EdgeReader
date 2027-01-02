// Test the real bridge in the built hybrid image without network access.
import { spawnSync } from "node:child_process";

const binary = process.argv[2] === "--binary" ? process.argv[3] : null;
const image = binary ? null : process.argv[2];
if (!binary && !image) throw new Error("Pass a Docker image or --binary <path>.");

const base = {
  version: 1, url: "http://127.0.0.1/", timeoutMs: 1000,
  maxResponseBytes: 1048576, maxSerializedBytes: 1048576,
  maxDomNodes: 20000, maxDepth: 512, allowedHosts: ["127.0.0.1"],
  enforcePinned: true,
  robotsSnapshot: { v: 1, origins: [{ origin: "http://127.0.0.1", allow: [], disallow: [] }] },
};
const cases = [
  ["private destination", base, "NAVIGATION_FAILED"],
  ["unknown host", { ...base, allowedHosts: ["example.com"] }, "POLICY_DENIED"],
  ["missing robots snapshot", { ...base, robotsSnapshot: undefined }, "POLICY_DENIED"],
  ["unpinned public host", {
    ...base, url: "https://example.com/", allowedHosts: ["example.com"], enforcePinned: false,
  }, "POLICY_DENIED"],
  ["excessive DOM budget", { ...base, maxDomNodes: 20001 }, "RESOURCE_LIMIT_EXCEEDED"],
  ["oversized UTF-8 robots snapshot", {
    ...base, robotsSnapshot: { v: 1, origins: [{ origin: "http://127.0.0.1", allow: [], disallow: ["é".repeat(13000)] }] },
  }, "RESOURCE_LIMIT_EXCEEDED"],
];

for (const [name, request, expected] of cases) {
  const command = binary ?? "docker";
  const args = binary ? [] : ["run", "--rm", "-i", "--network", "none", "--memory", "256m",
    "--cap-drop=ALL", "--security-opt", "no-new-privileges",
    "--entrypoint", "edgereader-browser", image];
  const result = spawnSync(command, args, {
    input: `${JSON.stringify(request)}\n`, encoding: "utf8", timeout: 15000, maxBuffer: 1024 * 1024,
  });
  if (result.error || result.status !== 0) throw new Error(`${name}: bridge process failed`);
  const response = JSON.parse(result.stdout.trim());
  if (response.status !== "error" || response.error?.code !== expected) {
    throw new Error(`${name}: expected ${expected}, received ${response.error?.code ?? response.status}`);
  }
  console.log(`PASS ${name}`);
}
