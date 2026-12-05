#!/usr/bin/env node
/**
 * Responsibility: Zero-friction setup for a self-hosted EdgeReader Worker —
 * generate (or reuse) local secrets, authenticate Cloudflare, push the secrets,
 * auto-provision D1 + deploy, then smoke-test the live /health endpoint.
 *
 * Uses only Node built-ins (node:crypto, node:fs, node:child_process) and never
 * interpolates a shell string: every external command is argv-based via spawnSync.
 */

import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const DEV_VARS = ".dev.vars";
const WORKER_URL_RE = /https:\/\/[^\s]+\.workers\.dev/;

/** Print a fatal error and exit non-zero. */
function fail(message) {
  console.error(`\n\u2717 ${message}`);
  process.exit(1);
}

/** Run `npx wrangler <args>` (argv only, no shell) and return the spawnSync result. */
function run(args, { stdin, stdio = "inherit" } = {}) {
  const result = spawnSync("npx", ["wrangler", ...args], {
    stdio,
    input: stdin,
    encoding: "utf-8",
  });
  if (result.error) {
    fail(`failed to run \`npx wrangler ${args.join(" ")}\`: ${result.error.message}`);
  }
  return result;
}

/** Read `NAME=value` from .dev.vars text; returns "" when absent. */
function readVar(text, name) {
  const match = text.match(new RegExp(`^${name}=(.*)$`, "m"));
  return match ? match[1].trim() : "";
}

/**
 * Step 2 — Secrets (idempotent).
 * Generate a fresh keypair into .dev.vars (mode 0600) when missing; otherwise
 * reuse the existing values without overwriting the file.
 */
function loadOrGenerateSecrets() {
  if (existsSync(DEV_VARS)) {
    const text = readFileSync(DEV_VARS, "utf-8");
    const apiKeyHash = readVar(text, "API_KEYS_HASHED");
    const serverSecret = readVar(text, "SERVER_SECRET");
    if (!apiKeyHash || !serverSecret) {
      fail(`${DEV_VARS} exists but is missing API_KEYS_HASHED or SERVER_SECRET.`);
    }
    console.log(`\u2022 Reusing existing ${DEV_VARS} (secrets left untouched).`);
    return { apiKeyHash, serverSecret, rawKey: null, generated: false };
  }

  const rawKey = randomBytes(32).toString("hex");
  const apiKeyHash = createHash("sha256").update(rawKey).digest("hex");
  const serverSecret = randomBytes(32).toString("hex");
  const body = `API_KEYS_HASHED=${apiKeyHash}\nSERVER_SECRET=${serverSecret}\n`;
  writeFileSync(DEV_VARS, body, { mode: 0o600 });
  chmodSync(DEV_VARS, 0o600);
  console.log(`\u2022 Generated a fresh API key + server secret into ${DEV_VARS} (mode 0600).`);
  return { apiKeyHash, serverSecret, rawKey, generated: true };
}

/**
 * Step 1 — Cloudflare auth.
 * Verify `wrangler whoami` up front; when it fails, launch an interactive
 * `wrangler login` only in a TTY and re-verify afterwards. Non-interactive
 * runs must supply CLOUDFLARE_API_TOKEN or stop before anything is generated.
 *
 * `wrangler whoami` exits 0 even when unauthenticated (verified on 4.169.1),
 * so success is judged on its output, not its exit code.
 */
function runWhoami() {
  const result = run(["whoami"], { stdio: ["ignore", "pipe", "pipe"] });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  return result.status === 0 && !/not authenticated/i.test(output);
}

function ensureAuth() {
  if (runWhoami()) {
    console.log("\u2022 Cloudflare: already authenticated.");
    return;
  }
  if (!process.stdin.isTTY) {
    if (process.env.CLOUDFLARE_API_TOKEN) {
      fail("Cloudflare authentication failed even though CLOUDFLARE_API_TOKEN is set — the token may be invalid or lack the required permissions (Workers scripts + D1). Check the token and try again.");
    }
    fail("Cloudflare authentication failed in a non-interactive environment. Set CLOUDFLARE_API_TOKEN (a token with Workers and D1 permissions) and re-run, or run `npx wrangler login` in an interactive terminal first.");
  }
  console.log("\u2022 Not logged in — launching `wrangler login` (finish the browser flow).");
  if (run(["login"]).status !== 0) {
    fail("`wrangler login` failed or was cancelled.");
  }
  if (!runWhoami()) {
    fail("Cloudflare authentication still fails after `wrangler login` — `wrangler whoami` did not succeed. Check your account and try again.");
  }
  console.log("\u2022 Cloudflare: authenticated.");
}

/** Step 3 — Push one secret to Cloudflare via stdin (never typed or hashed by hand). */
function pushSecret(name, value) {
  const result = run(["secret", "put", name], {
    stdin: value,
    stdio: ["pipe", "inherit", "inherit"],
  });
  if (result.status !== 0) {
    fail(`failed to set Cloudflare secret ${name}.`);
  }
  console.log(`\u2022 Set Cloudflare secret ${name}.`);
}

/** Step 4a — Deploy, streaming logs while capturing the workers.dev URL. */
function deploy() {
  const result = spawnSync("npx", ["wrangler", "deploy"], {
    stdio: ["ignore", "pipe", "inherit"],
    encoding: "utf-8",
  });
  if (result.error) {
    fail(`failed to run \`npx wrangler deploy\`: ${result.error.message}`);
  }
  const output = result.stdout ?? "";
  process.stdout.write(output);
  if (result.status !== 0) {
    fail("`wrangler deploy` failed.");
  }
  const match = output.match(WORKER_URL_RE);
  if (!match) {
    fail("could not find the deployed workers.dev URL in the wrangler output.");
  }
  return match[0];
}

/** Step 4b — Apply D1 migrations (0001\u20130003) against the remote database. */
function applyMigrations() {
  const result = run(["d1", "migrations", "apply", "DB", "--remote", "--force"]);
  if (result.status !== 0) {
    fail("`wrangler d1 migrations apply DB --remote --force` failed.");
  }
  console.log("\u2022 Applied D1 migrations to the remote database.");
}

/** Step 5a — Fetch <url>/health and confirm HTTP 200. */
async function smokeTest(url) {
  const healthUrl = `${url}/health`;
  let response;
  try {
    response = await fetch(healthUrl);
  } catch (error) {
    fail(`smoke test failed: could not reach ${healthUrl} (${error.message}).`);
  }
  if (response.status !== 200) {
    fail(`smoke test failed: GET ${healthUrl} returned HTTP ${response.status}.`);
  }
  console.log(`\u2022 Smoke test passed: GET ${healthUrl} \u2192 200.`);
}

/** Step 5b — Print the live URL, the raw key (when new), and a ready curl command. */
function printSummary(url, rawKey, generated) {
  const key = rawKey ?? "<your-raw-key>";
  console.log("\n\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500");
  console.log("EdgeReader is live.");
  console.log(`  Worker URL: ${url}`);
  if (generated && rawKey) {
    console.log("");
    console.log("  \u26a0  SAVE THIS API KEY NOW \u2014 it is not stored anywhere in plaintext:");
    console.log(`     ${rawKey}`);
    console.log("  Only its SHA-256 hash was saved; losing it means generating a new one.");
  } else {
    console.log("  (Reused existing .dev.vars; your raw key was not re-displayed.)");
  }
  console.log("");
  console.log("Try it:");
  console.log(`  curl -s -X POST ${url}/v1/open \\`);
  console.log(`    -H "Authorization: Bearer ${key}" \\`);
  console.log('    -H "Content-Type: application/json" \\');
  console.log(`    -d '{"url":"https://example.com/"}'`);
  console.log("\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500");
}

async function main() {
  console.log("EdgeReader quickstart \u2014 provisioning a self-hosted Worker.\n");

  ensureAuth();
  const { apiKeyHash, serverSecret, rawKey, generated } = loadOrGenerateSecrets();
  pushSecret("API_KEYS_HASHED", apiKeyHash);
  pushSecret("SERVER_SECRET", serverSecret);

  const url = deploy();
  console.log(`\u2022 Deployed: ${url}`);
  applyMigrations();

  await smokeTest(url);
  printSummary(url, rawKey, generated);
}

main().catch((error) => fail(error?.stack ?? String(error)));