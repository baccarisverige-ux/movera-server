// The verdict of live-location-load.mjs: the same load with sharing off (before) and on (after). Pure, no I/O.
// phone-load.mjs itself passes on the NUMBER of calls only; this looks at the answers and the time.

export const BAR = Object.freeze({
  minSends: 200, // fewer live-location calls than this prove nothing
  maxP95Ms: 200, // GPS call target of the Rules plan ("GPS POST < 200 ms"); a proposal until the owner confirms it
  maxP95Growth: 1.25, // sharing on may cost at most a quarter more than off …
  slackMs: 25, // … or this many ms, so two very fast runs do not fail on noise
  minFrameShare: 0.8, // positions that reached the other phone, of those sent (streams open and close during a run)
  maxEdgeShare: 0.01, // visits that may end so near a timer's last tick that it did not run; PROPOSED, not yet agreed
  maxToolLagMs: 100, // above this the load tool was the slow part, not the server
});

/** Requests of one kind over all states, from a report of counts.mjs. */
export function liveSends(report) {
  let n = 0;
  for (const s of Object.values(report.states ?? {})) for (const [id, e] of Object.entries(s.endpoints ?? {})) if (id.includes("live-location")) n += e.count;
  return n;
}

const wrong = (r) => Object.fromEntries(Object.entries(r.timers ?? {}).filter(([, t]) => t.problems.length > 0).map(([k, t]) => [k, t.problems]));
/** Visits that used the edge (timerCheck.mjs), of all visits of all timers. */
export function edgeUse(r) {
  const rows = Object.values(r.timers ?? {});
  const used = rows.reduce((n, t) => n + t.edge.length, 0);
  const visits = rows.reduce((n, t) => n + t.visits, 0);
  return { used, visits, share: visits ? Math.round((used / visits) * 10_000) / 10_000 : 0, edgeMs: r.timerEdgeMs ?? 0 };
}
const exact = (r, bar) => Object.keys(r.timers ?? {}).length > 0 && Object.keys(wrong(r)).length === 0 && edgeUse(r).share <= bar.maxEdgeShare;
const tooMany = (r) => Object.fromEntries(Object.entries(r.errors ?? {}).filter(([k]) => k.includes("→ 429")));

export function verdict(off, on, bar = BAR) {
  const sends = liveSends(on);
  const frames = on.extra?.["live.frames"] ?? 0;
  const p95Off = off.latencyFromPlannedMs?.p95 ?? null;
  const p95On = on.latencyFromPlannedMs?.p95 ?? null;
  // A send that arrives just as the rider gets in is refused by the contract (409 live_location_not_active): not a fault.
  const badLive = Object.entries(on.errors ?? {}).filter(([k]) => k.includes("live-location") && !k.includes("live_location_not_active"));
  const serverErrors = (r) => Object.entries(r.status ?? {}).reduce((n, [code, c]) => n + (Number(code) === 0 || Number(code) >= 500 ? c : 0), 0);
  const limit = p95Off === null ? null : Math.min(bar.maxP95Ms, Math.max(p95Off * bar.maxP95Growth, p95Off + bar.slackMs));
  const checks = [
    { name: "enough positions sent", ok: sends >= bar.minSends, got: sends, bar: bar.minSends },
    { name: "none sent in the run with sharing off", ok: liveSends(off) === 0, got: liveSends(off), bar: 0 },
    // Until 2026-12-25: every call within 10 % of ONE EVEN RATE per state, which short visits cannot give (now only shown).
    { name: "every timer sends exactly what the app's timer gives", ok: exact(off, bar) && exact(on, bar), got: { off: { wrong: wrong(off), edge: edgeUse(off) }, on: { wrong: wrong(on), edge: edgeUse(on) } }, bar: `no difference, visit by visit; the edge in at most ${bar.maxEdgeShare * 100} % of the visits` },
    // Every phone has its own address (phone-load.mjs), so a refusal here is a limit that the app's own pace reaches.
    { name: "no call refused for too many calls (429)", ok: Object.keys(tooMany(off)).length + Object.keys(tooMany(on)).length === 0, got: { off: tooMany(off), on: tooMany(on) }, bar: "none" },
    { name: "no position refused", ok: badLive.length === 0, got: Object.fromEntries(badLive), bar: "none" },
    { name: "no server error or lost answer", ok: serverErrors(on) === 0, got: serverErrors(on), bar: 0 },
    { name: "positions reach the other phone", ok: sends > 0 && frames / sends >= bar.minFrameShare, got: sends ? Math.round((frames / sends) * 100) / 100 : 0, bar: bar.minFrameShare },
    { name: "95 of 100 answers in time (ms)", ok: p95On !== null && limit !== null && p95On <= limit, got: p95On, bar: limit },
    { name: "the tool kept up (ms)", ok: [off, on].every((r) => (r.toolLagMs?.p95 ?? Infinity) <= bar.maxToolLagMs), got: [off.toolLagMs?.p95 ?? null, on.toolLagMs?.p95 ?? null], bar: bar.maxToolLagMs },
  ];
  // Shown: every timer, and the old check with its reason.
  const shown = { timers: { off: off.timers ?? {}, on: on.timers ?? {} }, oldCallCountCheck: { off: off.pass === true, on: on.pass === true, why: "one even rate for every call, within 10 %; short visits cannot give that. The run of 2026-12-25 stays 7 of 8, NOT PASSED" } };
  return { pass: checks.every((c) => c.ok), checks, shown, p95: { off: p95Off, on: p95On } };
}
