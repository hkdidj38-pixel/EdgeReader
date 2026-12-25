import { readFileSync } from "node:fs";

// Codacy File-Access remediation: read a fixed report filename and reject any
// other argument instead of performing a dynamic path read.
const REPORT_PATH = "browser-security-results.json";
const requested = process.argv[2] ?? REPORT_PATH;
if (requested !== REPORT_PATH) {
  throw new Error("expected the fixed browser-security-results.json report path");
}
const report = JSON.parse(readFileSync("browser-security-results.json", "utf8"));
const suites = report.testResults ?? report.files ?? [];
if (!Array.isArray(suites) || !suites.some((suite) => String(suite.name ?? suite.filepath ?? suite.file ?? "").includes("browser-security.test.ts"))) {
  throw new Error("browser-security.test.ts is absent from the real-binary test report");
}
const total = Number(report.numTotalTests ?? report.numTests ?? 0);
const passed = Number(report.numPassedTests ?? report.numPassed ?? 0);
const failed = Number(report.numFailedTests ?? report.numFailed ?? 0);
const pending = Number(report.numPendingTests ?? report.numSkippedTests ?? report.numPending ?? 0);
if (total < 26) throw new Error(`expected at least 26 browser-security assertions, found ${total}`);
if (passed < 26 || failed !== 0 || pending !== 0) {
  throw new Error(`browser-security must execute at least 26 tests with no failures/skips (total=${total}, passed=${passed}, failed=${failed}, skipped=${pending})`);
}
console.log(JSON.stringify({ status: "ok", suite: "browser-security.test.ts", total, passed, failed, skipped: pending }));
