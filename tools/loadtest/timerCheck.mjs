// The exact count check: did every phone send what the app's timers give in the time each timer ran? Pure, no I/O.
// Visit by visit, so a call too few in one visit is never hidden by one too many in another. The periods come from the
// cadence table (cadences.mjs), never from the phone that is checked.
import { CADENCES } from "./cadences.mjs";

export const timerKey = (e) => e.timer ?? e.id;
const entriesOf = (app) => Object.values(CADENCES[app]).flat();

/** The planned times of an app timer that ran from `from` until `end` (a tick at the very end is not given). */
export function plannedTicks(entry, from, end, answers = []) {
  // `answers`: [when, seconds] the server set the period to (entry.dynamic); it holds from the tick after it came.
  const everyAt = (at) => answers.reduce((s, [when, v]) => (when < at ? Math.min(entry.dynamic.max, Math.max(entry.dynamic.min, v)) : s), entry.every) * 1000;
  const out = [];
  for (let p = entry.immediate ? from : from + entry.every * 1000; p < end; p += everyAt(p)) out.push(p);
  return out;
}

export class TimerCheck {
  constructor() {
    this.rows = new Map();
  }
  row(app, key) {
    const k = `${app}|${key}`;
    if (!this.rows.has(k)) this.rows.set(k, { visits: 0, due: 0, sent: 0, missedLast: [], tooFew: 0, tooMany: 0, ms: 0 });
    return this.rows.get(k);
  }
  /** One timer of one phone stopped at `end`. `ticks`: the planned time of every tick that ran, in order. */
  stopped(app, key, { from, end, ticks, answers }) {
    const row = this.row(app, key);
    row.visits++;
    row.ms += end - from;
    row.sent += ticks.length;
    const entry = entriesOf(app).find((e) => timerKey(e) === key);
    if (!entry) return void (row.tooMany += ticks.length); // a timer the app does not have
    const planned = plannedTicks(entry, from, end, answers);
    row.due += planned.length;
    const ran = new Set(ticks);
    const missing = planned.filter((p) => !ran.has(p));
    row.tooMany += ticks.length - (planned.length - missing.length); // at a time the app has no tick, or twice at one
    // Only the LAST planned tick alone can be excused, and only very near the end: judged in report().
    if (missing.length === 1 && missing[0] === planned.at(-1)) row.missedLast.push({ visit: row.visits, msBeforeEnd: end - missing[0] });
    else row.tooFew += missing.length;
  }
  /**
   * One row per timer of the app. `stayMs`: "app|state" → ms the phones were there; `requests`: "app|state|id" → calls
   * that got an answer or were lost. `problems` is empty only when everything is exact.
   *
   * `edgeMs`: the longest delay of a timer the TOOL measured in this same run (0 in simulated time). A computer timer runs
   * some ms late, so a visit that ended less than that after its last planned tick may have ended before the tick ran.
   * Those visits are listed in `edge`, one by one. Any other missing tick, and any tick too many, is a problem.
   */
  report(stayMs, requests, edgeMs = 0) {
    const out = {};
    for (const app of Object.keys(CADENCES)) {
      for (const key of new Set(entriesOf(app).map(timerKey))) {
        const states = Object.entries(CADENCES[app]).filter(([, list]) => list.some((e) => timerKey(e) === key));
        const inState = states.reduce((n, [s]) => n + (stayMs.get(`${app}|${s}`) ?? 0), 0);
        const ids = new Map(entriesOf(app).filter((e) => timerKey(e) === key).map((e) => [e.id, e.batch?.length ?? 1]));
        const seen = [...requests].map(([k, n]) => [...k.split("|"), n]).filter(([a, , id]) => a === app && ids.has(id));
        if (inState === 0 && !this.rows.has(`${app}|${key}`) && seen.length === 0) continue; // no phone was in a state with this timer
        const row = this.row(app, key);
        const problems = [];
        const edge = row.missedLast.filter((m) => m.msBeforeEnd < edgeMs);
        const tooFew = row.tooFew + row.missedLast.length - edge.length;
        if (tooFew) problems.push(`${tooFew} too few`);
        if (row.tooMany) problems.push(`${row.tooMany} too many`);
        if (row.ms !== inState) problems.push(`ran ${row.ms} ms, the phones were ${inState} ms in its states`);
        // What the phones really sent for it, under the right state.
        let calls = 0;
        let perTick = 1;
        for (const [, state, id, n] of seen) {
          calls += n;
          perTick = ids.get(id);
          if (!(CADENCES[app][state] ?? []).some((e) => e.id === id)) problems.push(`${n} sent in ${state}, where the app does not send it`);
        }
        if (calls !== row.sent * perTick) problems.push(`${calls} calls for ${row.sent} ticks`);
        out[`${app} ${key}`] = { visits: row.visits, due: row.due, sent: row.sent, calls, edge, problems };
      }
    }
    // A timer of a phone that the app does not have at all.
    for (const [k, row] of this.rows) {
      const [app, key] = k.split("|");
      if (!(`${app} ${key}` in out)) out[`${app} ${key}`] = { visits: row.visits, due: 0, sent: row.sent, calls: 0, edge: [], problems: ["the app has no such timer"] };
    }
    return out;
  }
}
