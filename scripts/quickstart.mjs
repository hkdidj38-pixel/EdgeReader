#!/usr/bin/env node
/**
 * Responsibility: Zero-friction setup for a self-hosted EdgeReader Worker —
 * authenticate Cloudflare, generate (or reuse) local secrets, push the secrets,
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
 * Step 1 — Cloudflare auth (verified BEFORE any secret is generated or changed).
 * `wrangler whoami` is the source of truth, but its exit status alone is NOT:
 * wrangler can exit 0 while printing "You are not authenticated", so the output
 * is inspected too. Non-interactive runs (no TTY) cannot complete the
 * browser-based `wrangler login` flow and must instead authenticate via the
 * CLOUDFLARE_API_TOKEN environment variable. Interactive runs launch
 * `wrangler login`, then re-verify with `wrangler whoami` so a login that
 * reports success but did not authenticate still fails the setup.
 */
function whoami() {
  const result = spawnSync("npx", ["wrangler", "whoami"], {
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf-8",
  });
  if (result.error) {
    fail(`failed to run \`npx wrangler whoami\`: ${result.error.message}`);
  }
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  process.stdout.write(output);
  const authenticated =
    result.status === 0 &&
    /you are logged in/i.test(output) &&
    !/not authenticated/i.test(output);
  return { authenticated };
}

function ensureAuth() {
  if (whoami().authenticated) {
    console.log("\u2022 Cloudflare: already authenticated.");
    return;
  }

  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (!interactive) {
    if (process.env.CLOUDFLARE_API_TOKEN) {
      fail(
        "`wrangler whoami` is not authenticated even though CLOUDFLARE_API_TOKEN is set. " +
          "The token may be invalid, expired, or missing the required account permissions " +
          "(it needs Workers Scripts:Edit and D1:Edit at minimum)."
      );
    }
    fail(
      "Cloudflare authentication failed, and this run is non-interactive so `wrangler login` " +
        "cannot complete its browser flow. Set the CLOUDFLARE_API_TOKEN environment variable " +
        "to an API token with Workers Scripts:Edit and D1:Edit permissions, then re-run " +
        "`npm run quickstart`. No secrets were generated or changed."
    );
  }

  console.log("\u2022 Not logged in \u2014 launching `wrangler login` (finish the browser flow).");
  const login = run(["login"]);
  if (login.status !== 0) {
    fail("`wrangler login` failed or was cancelled.");
  }

  if (!whoami().authenticated) {
    fail(
      "`wrangler login` reported success, but `wrangler whoami` still reports you are " +
        "not authenticated. Re-run `npm run quickstart`, or set CLOUDFLARE_API_TOKEN for " +
        "non-interactive environments."
    );
  }
  console.log("\u2022 Cloudflare: authenticated (re-verified with `wrangler whoami`).");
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
  // Wrangler 4.169.1 accepts `-y` or `--force` (not `--yes`) to skip the prompt.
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
