import { readFileSync } from "node:fs";

// Fixed report filename: the caller cannot point this check at another file.
const REPORT_PATH = "hosted-probe-results.json";
const requested = process.argv[2] ?? REPORT_PATH;
if (requested !== REPORT_PATH) {
  throw new Error("expected the fixed hosted-probe-results.json report path");
}
const report = JSON.parse(readFileSync("hosted-probe-results.json", "utf8"));
const suites = report.testResults ?? report.files ?? [];
if (!Array.isArray(suites) || !suites.some((suite) =>
  String(suite.name ?? suite.filepath ?? suite.file ?? "").includes("browser-hosted-rust.test.ts"))) {
  throw new Error("browser-hosted-rust.test.ts is absent from the hosted probe report");
}
const total = Number(report.numTotalTests ?? report.numTests ?? 0);
const passed = Number(report.numPassedTests ?? report.numPassed ?? 0);
const failed = Number(report.numFailedTests ?? report.numFailed ?? 0);
const pending = Number(report.numPendingTests ?? report.numSkippedTests ?? report.numPending ?? 0);
if (total !== 8) throw new Error(`expected exactly 8 hosted executable tests, found ${total}`);
if (passed !== 8 || failed !== 0 || pending !== 0) {
  throw new Error(`hosted executable tests must be 8/8 with no failures or skips (total=${total}, passed=${passed}, failed=${failed}, skipped=${pending})`);
}
console.log(JSON.stringify({ status: "ok", suite: "browser-hosted-rust.test.ts", total, passed, failed, skipped: pending }));
