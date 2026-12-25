#!/usr/bin/env node
/**
 * Verifies the Gate 1 parser-supply-chain closure:
 * - vendored artifact SHA-256 sums (root and apify copies)
 * - patched Cheerio/domutils/parse5 resolutions in both lockfiles
 * - no domutils < 4.1.0 or parse5 < 8.1.1 entries in either tree
 *
 * All filesystem paths are literals so the check avoids dynamic file access
 * (Codacy File-Access) while remaining reproducible.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const failures = [];
const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");

const CHEERIO_SHA = "d60a9b5d561403825de224f13c46c6e99efeaeb338fecaad1fc93651185e5dfe";
const DOMUTILS_SHA = "8a0ce00797e7c20926661cdeac8eec17312be8b59ac560c0cbe044f0acb66dee";

const sums = readFileSync("vendor/SHA256SUMS", "utf8");
const rootCheerio = readFileSync("vendor/cheerio-1.2.0-patched.tgz");
const rootDomutils = readFileSync("vendor/domutils-4.1.2-patched.tgz");
const apifyCheerio = readFileSync("apify/vendor/cheerio-1.2.0-patched.tgz");
const apifyDomutils = readFileSync("apify/vendor/domutils-4.1.2-patched.tgz");
const rootLock = JSON.parse(readFileSync("package-lock.json", "utf8"));
const apifyLock = JSON.parse(readFileSync("apify/package-lock.json", "utf8"));

const expectedSums = new Map(
  sums
    .trim()
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => {
      const match = /^([0-9a-f]{64})\s+(.+)$/.exec(line);
      if (!match) failures.push(`malformed SHA256SUMS line: ${line}`);
      return [match?.[2], match?.[1]];
    }),
);

for (const [path, expected] of [
  ["vendor/cheerio-1.2.0-patched.tgz", CHEERIO_SHA],
  ["vendor/domutils-4.1.2-patched.tgz", DOMUTILS_SHA],
  ["apify/vendor/cheerio-1.2.0-patched.tgz", CHEERIO_SHA],
  ["apify/vendor/domutils-4.1.2-patched.tgz", DOMUTILS_SHA],
]) {
  if (expectedSums.get(path) !== expected) {
    failures.push(`SHA256SUMS entry missing/mismatch for ${path}`);
  }
}
if (sha256(rootCheerio) !== CHEERIO_SHA) {
  failures.push("SHA-256 mismatch for vendor/cheerio-1.2.0-patched.tgz");
}
if (sha256(rootDomutils) !== DOMUTILS_SHA) {
  failures.push("SHA-256 mismatch for vendor/domutils-4.1.2-patched.tgz");
}
if (sha256(apifyCheerio) !== CHEERIO_SHA) {
  failures.push("SHA-256 mismatch for apify/vendor/cheerio-1.2.0-patched.tgz");
}
if (sha256(apifyDomutils) !== DOMUTILS_SHA) {
  failures.push("SHA-256 mismatch for apify/vendor/domutils-4.1.2-patched.tgz");
}

function versionParts(version) {
  return version.split(/[.+-]/).map((part) => (/^\d+$/.test(part) ? Number(part) : part));
}

function lessThan(version, target) {
  const left = versionParts(version);
  const right = versionParts(target);
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const leftPart = left[index] ?? 0;
    const rightPart = right[index] ?? 0;
    if (typeof leftPart === "number" && typeof rightPart === "number") {
      if (leftPart !== rightPart) return leftPart < rightPart;
    } else if (leftPart !== rightPart) {
      return String(leftPart) < String(rightPart);
    }
  }
  return false;
}

function assertLock(label, lock) {
  const packages = lock.packages ?? {};
  const cheerio = packages["node_modules/cheerio"];
  const domutils = packages["node_modules/domutils"];
  const parse5 = packages["node_modules/parse5"];

  if (!cheerio) {
    failures.push(`${label}: cheerio missing from ${label} lockfile`);
  } else {
    if (cheerio.version !== "1.2.0") failures.push(`${label}: cheerio version ${cheerio.version} != 1.2.0`);
    if (!String(cheerio.resolved ?? "").includes("cheerio-1.2.0-patched.tgz")) {
      failures.push(`${label}: cheerio is not the patched vendor artifact (${cheerio.resolved})`);
    }
    if (cheerio.dependencies?.domutils !== "^4.1.2") {
      failures.push(`${label}: cheerio domutils range is ${cheerio.dependencies?.domutils}`);
    }
    if (cheerio.dependencies?.parse5 !== "^8.1.1") {
      failures.push(`${label}: cheerio parse5 range is ${cheerio.dependencies?.parse5}`);
    }
  }

  if (!domutils) {
    failures.push(`${label}: domutils missing from ${label} lockfile`);
  } else {
    if (domutils.version !== "4.1.2") failures.push(`${label}: domutils version ${domutils.version} != 4.1.2`);
    if (!String(domutils.resolved ?? "").includes("domutils-4.1.2-patched.tgz")) {
      failures.push(`${label}: domutils is not the patched vendor artifact (${domutils.resolved})`);
    }
  }

  if (!parse5) failures.push(`${label}: parse5 missing from ${label} lockfile`);
  else if (parse5.version !== "8.1.1") failures.push(`${label}: parse5 version ${parse5.version} != 8.1.1`);

  for (const [path, entry] of Object.entries(packages)) {
    const name = path.split("/").slice(-1)[0];
    if (name === "domutils" && entry?.version !== undefined && lessThan(entry.version, "4.1.0")) {
      failures.push(`${label}: vulnerable domutils ${path}@${entry.version}`);
    }
    if (name === "parse5" && entry?.version !== undefined && lessThan(entry.version, "8.1.1")) {
      failures.push(`${label}: vulnerable parse5 ${path}@${entry.version}`);
    }
  }
}

assertLock("root", rootLock);
assertLock("apify", apifyLock);

if (failures.length > 0) {
  console.error("vendor dependency check FAILED:");
  for (const failure of failures) console.error(` - ${failure}`);
  process.exit(1);
}

console.log("vendor dependency check OK");
console.log(" - cheerio: patched upstream commit 1cc073f artifact (d60a9b5d...)");
console.log(" - domutils: 4.1.2-patched (8a0ce007...), no domutils < 4.1.0");
console.log(" - parse5: 8.1.1, no parse5 < 8.1.1");