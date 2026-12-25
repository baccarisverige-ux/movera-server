// Is the cadence table still what the apps do? Reads the constants in the apps' own source (local checkouts, `git show`,
// nothing is changed there) and compares every period with the table, at the file and line the table names.
import { execFileSync } from "node:child_process";
import { CADENCES, LIVE_SHARE_TIMERS } from "./cadences.mjs";
import { timerKey } from "./timerCheck.mjs";

const git = (dir, ...a) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });

/** What is wrong with one table entry, given the text of the file it names ("" = nothing). */
export function periodProblem(entry, text) {
  const c = entry.constant;
  if (!c) return "the table names no constant";
  const line = text.split("\n")[c.line - 1] ?? "";
  const found = /^\s*(?:static const |const Duration )?([\w.]+)\s*=\s*(?:const )?Duration\(seconds: (\d+)\)/.exec(line);
  if (!found || found[1] !== c.name) return `${c.file}:${c.line} is not "${c.name} = Duration(seconds: …)" but "${line.trim()}"`;
  return Number(found[2]) === entry.every ? "" : `${c.file}:${c.line} says ${found[2]} s, the table ${entry.every} s`;
}

/** `dirs`: { rider, driver } → a checkout; `ref`: the commit or branch read. Problems per timer, and the commits read. */
export function compareWithApps(dirs, ref = "origin/main") {
  const problems = [];
  const commits = {};
  let timers = 0;
  for (const app of Object.keys(CADENCES)) {
    commits[app] = git(dirs[app], "rev-parse", ref).trim();
    for (const e of new Map([...Object.values(CADENCES[app]).flat(), LIVE_SHARE_TIMERS[app]].map((x) => [timerKey(x), x])).values()) {
      timers++;
      let text = "";
      try {
        text = git(dirs[app], "show", `${commits[app]}:${e.constant?.file}`);
      } catch {
        /* the file is gone: the line below says so */
      }
      const p = periodProblem(e, text);
      if (p) problems.push(`${app} ${timerKey(e)}: ${p}`);
    }
  }
  return { timers, problems, commits };
}
