/* global process, console */
// Load test of the shared live location (contract liveLocation): the same phones twice, sharing OFF then ON, at two
// sizes. Prints what it WOULD do and stops; it runs only with --run.
//
//   npm run build && LOADTEST_ADMIN_URL="postgres://…@127.0.0.1:5432/movera" \
//   node tools/loadtest/live-location-load.mjs --out-dir /tmp/live-load \
//   --rider-app <checkout> --driver-app <checkout> [--run]
//
// Every ride shares from both phones, one position per 8 s each (7.5 calls a minute per phone). Each run is
// phone-load.mjs, with its own guards: a private database that is made and dropped here, never a hosted one.
// RULE T: only branch code is load-tested; the script refuses a checkout that is exactly main.
// Exit 0 = passed, 1 = not passed or not run to the end, 2 = refused.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compareWithApps } from "./appSource.mjs";
import { checkTarget, LoadtestGuardError, redact } from "./guards.mjs";
import { edgeUse, verdict } from "./liveLocationVerdict.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DB = "movera_loadtest_live_location";
const SIZES = [
  { name: "small", drivers: 60, riders: 240, arrivals: 12 },
  { name: "large", drivers: 300, riders: 1200, arrivals: 60 },
];
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const git = (...a) => execFileSync("git", a, { cwd: HERE, encoding: "utf8" }).trim();

try {
  const outDir = path.resolve(arg("out-dir", "live-location-load"));
  const seconds = arg("seconds", "600");
  const head = git("rev-parse", "HEAD");
  if (head === git("rev-parse", "origin/main")) throw new LoadtestGuardError("this checkout is main; only branch code is load-tested (RULE T)");
  const plan = SIZES.flatMap((s) => ["off", "on"].map((share) => ({ ...s, share, out: path.join(outDir, `${s.name}-${share}.json`) })));
  console.log(`commit ${head}\n${plan.length} runs of ${seconds} s, one after the other:`);
  for (const p of plan) console.log(`  ${p.name}, sharing ${p.share}: ${p.drivers} drivers, ${p.arrivals} new riders a minute → ${p.out}`);
  if (!process.argv.includes("--run")) {
    console.log("Nothing was run. Add --run when the test may start.");
    process.exit(0);
  }
  checkTarget(process.env.LOADTEST_ADMIN_URL, DB, process.env);
  // The phones must do what the apps do today, else the run proves the tool against itself only.
  const dirs = { rider: arg("rider-app"), driver: arg("driver-app") };
  if (!dirs.rider || !dirs.driver) throw new LoadtestGuardError("--rider-app and --driver-app (checkouts of the two apps) are needed: every period is compared with their source");
  const apps = compareWithApps(dirs, arg("app-ref", "origin/main"));
  if (apps.problems.length) throw new LoadtestGuardError(`the cadence table is not what the apps do: ${apps.problems.join("; ")}`);
  console.log(`${apps.timers} timers have the period in the apps' source (rider ${apps.commits.rider.slice(0, 8)}, driver ${apps.commits.driver.slice(0, 8)})`);
  fs.mkdirSync(outDir, { recursive: true });
  let pass = true;
  for (const size of SIZES) {
    const reports = {};
    for (const p of plan.filter((x) => x.name === size.name)) {
      fs.rmSync(p.out, { force: true }); // never judge an older run's file
      const env = { ...process.env, LOADTEST_LIVE_SHARE: p.share === "on" ? "1" : "0" };
      const args = ["--db", DB, "--drivers", p.drivers, "--riders", p.riders, "--rider-arrivals", p.arrivals, "--seconds", seconds, "--seed", "60", "--zone-share", "Z001=0.6,FR-PC=0.4", "--out", p.out, "--i-know-this-drops", DB];
      const r = spawnSync(process.execPath, [path.join(HERE, "phone-load.mjs"), ...args.map(String)], { cwd: path.join(HERE, "../.."), env, stdio: "inherit" });
      // Exit 1 = its call counts were off; the file is there and the verdict says so. No file = the run broke.
      if (!fs.existsSync(p.out)) throw new Error(`the run ${p.name}/${p.share} ended without a result (exit ${r.status})`);
      reports[p.share] = JSON.parse(fs.readFileSync(p.out, "utf8")).report;
    }
    const v = verdict(reports.off, reports.on);
    pass &&= v.pass;
    fs.writeFileSync(path.join(outDir, `${size.name}-verdict.json`), JSON.stringify({ commit: head, apps: apps.commits, ...v }, null, 2));
    console.log(`\n${size.name}: ${v.pass ? "PASSED" : "NOT PASSED"} (95 of 100 answers within: off ${v.p95.off} ms, on ${v.p95.on} ms)`);
    for (const c of v.checks) console.log(`  ${c.ok ? "ok " : "NOT"} ${c.name}: ${JSON.stringify(c.got)} (bar ${JSON.stringify(c.bar)})`);
    const old = v.shown.oldCallCountCheck;
    console.log(`  old call-count check, shown only: off ${old.off ? "ok" : "NOT PASSED"}, on ${old.on ? "ok" : "NOT PASSED"} (${old.why})`);
    for (const share of ["off", "on"]) {
      const edge = edgeUse(reports[share]);
      console.log(`  sharing ${share}: ${edge.used} of ${edge.visits} visits used the edge of ${edge.edgeMs} ms (this run's longest timer delay)`);
      for (const [name, t] of Object.entries(v.shown.timers[share])) console.log(`    ${name}: ${t.sent} ticks sent, ${t.due} due, ${t.calls} calls, ${t.visits} visits${t.edge.length ? `, edge: ${t.edge.map((e) => `visit ${e.visit} (${e.msBeforeEnd} ms)`).join(", ")}` : ""}`);
    }
  }
  process.exit(pass ? 0 : 1);
} catch (e) {
  console.error(redact(e?.message ?? String(e)));
  process.exit(e instanceof LoadtestGuardError ? 2 : 1);
}
