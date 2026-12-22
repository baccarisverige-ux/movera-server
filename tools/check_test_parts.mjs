// The suite runs in parts in CI (.github/workflows/ci.yml). This proves the parts together ran every test file exactly
// once: the merged report must name the same files as `vitest list --filesOnly`. A lost or doubled file fails the check.
// Usage: node tools/check_test_parts.mjs <all-files.json> <merged-report.json>
import console from "node:console";
import { readFileSync } from "node:fs";
import process from "node:process";

const [listFile, reportFile] = process.argv.slice(2);
const expected = JSON.parse(readFileSync(listFile, "utf8")).map((item) => item.file);
const report = JSON.parse(readFileSync(reportFile, "utf8"));
const ran = report.testResults.map((item) => item.name);

const missing = expected.filter((file) => !ran.includes(file));
const unknown = ran.filter((file) => !expected.includes(file));
const twice = ran.filter((file, at) => ran.indexOf(file) !== at);
for (const [what, files] of [["NOT RUN by any part", missing], ["not in the suite", unknown], ["run by more than one part", twice]]) {
  for (const file of files) console.error(`check_test_parts: ${what}: ${file}`);
}
if (!expected.length || missing.length || unknown.length || twice.length) process.exit(1);
console.log(`check_test_parts: ok, ${ran.length} of ${expected.length} test files, ${report.numTotalTests} tests.`);
