// The exact count check: did every phone send what the app's timers give in the time each timer ran? Pure, no I/O.
// Visit by visit, so a call too few in one visit is never hidden by one too many in another. The periods come from the
// cadence table (cadences.mjs), never from the phone that is checked.
import { CADENCES } from "./cadences.mjs";

/**
 * Real clocks only: a timer stopped less than this after a planned tick may not have fired yet (a computer timer runs
 * some ms late; 12 ms was the most in the runs of 2026-12-25). Such a tick is counted apart, as `edge`. In simulated
 * time it is 0. One tick too many is never excused.
 */
export const EDGE_MS = 25;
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
  constructor(edgeMs = 0) {
    this.edgeMs = edgeMs;
    this.rows = new Map();
  }
  row(app, key) {
    const k = `${app}|${key}`;
    if (!this.rows.has(k)) this.rows.set(k, { visits: 0, due: 0, sent: 0, edge: 0, tooFew: 0, tooMany: 0, ms: 0 });
    return this.rows.get(k);
  }
  /** One timer of one phone stopped at `end` after `sent` ticks. */
  stopped(app, key, { from, end, sent, answers }) {
    const row = this.row(app, key);
    row.visits++;
    row.ms += end - from;
    row.sent += sent;
    const entry = entriesOf(app).find((e) => timerKey(e) === key);
    if (!entry) return void (row.tooMany += sent); // a timer the app does not have
    const planned = plannedTicks(entry, from, end, answers);
    let due = planned.length;
    if (sent === due - 1 && end - planned[due - 1] < this.edgeMs) {
      row.edge++;
      due--;
    }
    row.due += due;
    if (sent < due) row.tooFew += due - sent;
    if (sent > due) row.tooMany += sent - due;
  }
  /**
   * One row per timer of the app. `stayMs`: "app|state" → ms the phones were there; `requests`: "app|state|id" → calls
   * that got an answer or were lost. `problems` is empty only when everything is exact.
   */
  report(stayMs, requests) {
    const out = {};
    for (const app of Object.keys(CADENCES)) {
      for (const key of new Set(entriesOf(app).map(timerKey))) {
        const states = Object.entries(CADENCES[app]).filter(([, list]) => list.some((e) => timerKey(e) === key));
        const inState = states.reduce((n, [s]) => n + (stayMs.get(`${app}|${s}`) ?? 0), 0);
        if (inState === 0 && !this.rows.has(`${app}|${key}`)) continue; // no phone was in a state with this timer
        const row = this.row(app, key);
        const problems = [];
        if (row.tooFew) problems.push(`${row.tooFew} too few`);
        if (row.tooMany) problems.push(`${row.tooMany} too many`);
        if (row.ms !== inState) problems.push(`ran ${row.ms} ms, the phones were ${inState} ms in its states`);
        // What the phones really sent for it, under the right state.
        const ids = new Map(entriesOf(app).filter((e) => timerKey(e) === key).map((e) => [e.id, e.batch?.length ?? 1]));
        let calls = 0;
        let perTick = 1;
        for (const [k, n] of requests) {
          const [a, state, id] = k.split("|");
          if (a !== app || !ids.has(id)) continue;
          calls += n;
          perTick = ids.get(id);
          if (!(CADENCES[app][state] ?? []).some((e) => e.id === id)) problems.push(`${n} sent in ${state}, where the app does not send it`);
        }
        if (calls !== row.sent * perTick) problems.push(`${calls} calls for ${row.sent} ticks`);
        out[`${app} ${key}`] = { visits: row.visits, due: row.due, sent: row.sent, calls, edge: row.edge, problems };
      }
    }
    // A timer of a phone that the app does not have at all.
    for (const [k, row] of this.rows) {
      const [app, key] = k.split("|");
      if (!(`${app} ${key}` in out)) out[`${app} ${key}`] = { visits: row.visits, due: 0, sent: row.sent, calls: 0, edge: 0, problems: ["the app has no such timer"] };
    }
    return out;
  }
}
