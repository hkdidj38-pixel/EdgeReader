import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = process.cwd();
const manifest = resolve(root, "apify/browser/Cargo.toml");
const bridge = readFileSync(resolve(root, "apify/browser/src/main.rs"), "utf8");
const coreConfig = readFileSync(resolve(root, "apify/browser/vendor/oxibrowser-core/src/config.rs"), "utf8");
const runtime = readFileSync(resolve(root, "apify/browser/vendor/oxibrowser-core/src/js/runtime.rs"), "utf8");
const session = readFileSync(resolve(root, "apify/browser/vendor/oxibrowser-core/src/session.rs"), "utf8");
const cargoToml = readFileSync(manifest, "utf8");
const pinnedRev = "b6a591efb3f66eff0343dcb7bc460d0206a05388";
if (!cargoToml.includes(pinnedRev) || !cargoToml.includes('oxibrowser-core = { path = "vendor/oxibrowser-core" }')) {
  throw new Error("browser dependency is not pinned and patched through the reviewed vendor directory");
}
if (!/disable_websocket:\s*true/.test(bridge) || !/disable_websocket/.test(coreConfig) ||
    !runtime.includes("disable_websocket") || !session.includes("disable_websocket")) {
  throw new Error("required native WebSocket-disable patch is absent or not enabled by the bridge");
}
const metadata = JSON.parse(execFileSync("cargo", [
  "metadata", "--locked", "--format-version", "1", "--manifest-path", manifest,
], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }));
const core = metadata.packages.find((pkg) => pkg.name === "oxibrowser-core");
if (!core || resolve(core.manifest_path) !== resolve(root, "apify/browser/vendor/oxibrowser-core/Cargo.toml")) {
  throw new Error("Cargo metadata does not resolve oxibrowser-core to the reviewed patched source");
}
console.log(JSON.stringify({ status: "ok", upstreamRev: pinnedRev, patchedManifest: core.manifest_path, websocketDisabled: true }));
