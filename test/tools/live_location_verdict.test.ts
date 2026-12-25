import { describe, expect, it } from "vitest";
import { edgeUse, liveSends, verdict, type LoadReport } from "../../tools/loadtest/liveLocationVerdict.mjs";

const row = (problems: string[] = []) => ({ visits: 1, due: 5, sent: 5, calls: 5, edge: [] as { visit: number; msBeforeEnd: number }[], problems });
const report = (o: Partial<LoadReport> = {}, sends = 0): LoadReport => ({
  pass: true,
  states: { "rider.waiting": { endpoints: { "PUT /trips/{id}/live-location (rider)": { count: sends }, "GET /x": { count: 999 } } } },
  status: { "200": 1000 },
  errors: {},
  toolLagMs: { p95: 5 },
  latencyFromPlannedMs: { p95: 40 },
  timers: { "rider x": row() },
  extra: {},
  ...o,
});
const off = report();
const on = (o: Partial<LoadReport> = {}, sends = 500) => report({ extra: { "live.frames": 480 }, latencyFromPlannedMs: { p95: 50 }, ...o }, sends);
const failed = (a: LoadReport, b: LoadReport) => verdict(a, b).checks.filter((c) => !c.ok).map((c) => c.name);

describe("live location load test: the verdict", () => {
  it("passes a good pair and counts only live-location calls", () => {
    expect(liveSends(on())).toBe(500);
    expect(verdict(off, on()).pass).toBe(true);
  });
  it("a position refused because the rider just got in is not a fault", () => {
    expect(verdict(off, on({ errors: { "rider PUT /trips/{id}/live-location (rider) → 409 live_location_not_active": 9 } })).pass).toBe(true);
  });
  it("shows the old check (one even rate) without judging by it", () => {
    const v = verdict(off, on({ pass: false }));
    expect(v.pass).toBe(true);
    expect(v.shown.oldCallCountCheck).toMatchObject({ off: true, on: false, why: expect.stringContaining("7 of 8, NOT PASSED") });
  });
  it("judges how many visits used the edge, and says which", () => {
    const used = (n: number) => on({ timerEdgeMs: 30, timers: { "rider x": { ...row(), visits: 200, edge: Array.from({ length: n }, (_, i) => ({ visit: i + 1, msBeforeEnd: 4 })) } } });
    expect(edgeUse(used(2))).toEqual({ used: 2, visits: 200, share: 0.01, edgeMs: 30 });
    expect(verdict(off, used(2)).pass).toBe(true);
    expect(failed(off, used(3))).toEqual(["every timer sends exactly what the app's timer gives"]);
  });
  it.each<[string, LoadReport, LoadReport]>([
    ["enough positions sent", off, on({ extra: { "live.frames": 90 } }, 100)],
    ["none sent in the run with sharing off", report({}, 3), on()],
    ["every timer sends exactly what the app's timer gives", off, on({ timers: { "rider x": row(), "rider y": row(["1 too few"]) } })],
    ["every timer sends exactly what the app's timer gives", report({ timers: { "rider x": row(["1 too many"]) } }), on()],
    ["every timer sends exactly what the app's timer gives", off, on({ timers: {} })],
    ["no call refused for too many calls (429)", off, on({ errors: { "rider GET /rider/nearby-vehicles (choose) → 429 too_many_requests": 1 } })],
    ["no call refused for too many calls (429)", report({ errors: { "driver GET /driver/surge-map → 429 rate_limited": 1 } }), on()],
    ["no position refused", off, on({ errors: { "driver PUT /trips/{id}/live-location (driver) → 403 forbidden": 1 } })],
    ["no server error or lost answer", off, on({ status: { "200": 900, "503": 1 } })],
    ["no server error or lost answer", off, on({ status: { "200": 900, "0": 1 } })],
    ["positions reach the other phone", off, on({ extra: { "live.frames": 100 } })],
    ["95 of 100 answers in time (ms)", off, on({ latencyFromPlannedMs: { p95: 80 } })],
    ["95 of 100 answers in time (ms)", report({ latencyFromPlannedMs: { p95: 190 } }), on({ latencyFromPlannedMs: { p95: 210 } })],
    ["the tool kept up (ms)", off, on({ toolLagMs: { p95: 400 } })],
  ])("fails alone on: %s", (name, a, b) => {
    expect(failed(a, b)).toEqual([name]);
  });
});
