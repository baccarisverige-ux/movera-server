import { describe, expect, it } from "vitest";
import { CADENCES, type CadenceEntry } from "../../tools/loadtest/cadences.mjs";
import { DriverPhone, RiderPhone } from "../../tools/loadtest/phones.mjs";
import { runVirtual } from "../../tools/loadtest/simulate.mjs";
import { EDGE_MS, plannedTicks, TimerCheck, timerKey } from "../../tools/loadtest/timerCheck.mjs";

/** The exact count check: every timer, every visit, against what the app's timer gives. Short visits as in the load test. */
const short = { riderDwell: { home: 120_000, choose: 60_000, receipt: 60_000 }, driverDwell: { toPickup: 240_000, atPickup: 60_000, onTrip: 600_000 } };
const run = async () => (await runVirtual({ minutes: 60, riderArrivalsPerMinute: 12, drivers: 60, ...short })).report.timers;
const problems = (t: Awaited<ReturnType<typeof run>>) => Object.fromEntries(Object.entries(t).filter(([, r]) => r.problems.length > 0).map(([k, r]) => [k, r.problems.join("; ")]));
type Phone = { startTimer(e: CadenceEntry, from: number): void; send(id: string, ...rest: unknown[]): Promise<unknown>; enter(s: string | null): void };
const PHONE = Object.getPrototypeOf(RiderPhone.prototype) as Phone;

describe("plannedTicks", () => {
  const e = (o: Partial<CadenceEntry> = {}): CadenceEntry => ({ id: "x", method: "GET", every: 60, source: "", ...o });
  it("gives whole periods, and the first at once only for an immediate timer", () => {
    expect(plannedTicks(e(), 0, 59_999)).toEqual([]);
    expect(plannedTicks(e(), 0, 60_000)).toEqual([]); // stopped at the very moment of the tick
    expect(plannedTicks(e(), 0, 130_000)).toEqual([60_000, 120_000]);
    expect(plannedTicks(e({ immediate: true }), 0, 61_000)).toEqual([0, 60_000]);
  });
  it("follows a period the server set, from the tick after the answer, inside the app's limits", () => {
    const d = e({ every: 5, dynamic: { field: "s", min: 5, max: 30 } });
    expect(plannedTicks(d, 0, 45_001, [[5_100, 20]])).toEqual([5_000, 10_000, 30_000]);
    expect(plannedTicks(d, 0, 50_000, [[5_100, 900]])).toEqual([5_000, 10_000, 40_000]);
  });
});

describe("the exact count check", () => {
  it("is green for the real phones, every timer of both apps, although the visits are short", async () => {
    const t = await run();
    const all = (["rider", "driver"] as const).flatMap((app) => [...new Set(Object.values(CADENCES[app]).flat().map((e) => `${app} ${timerKey(e)}`))]);
    expect(Object.keys(t).sort()).toEqual(all.sort());
    expect(problems(t)).toEqual({});
  });

  /** Runs with one method of the phones broken, then puts it back. */
  const broken = async (name: keyof Phone, make: (old: (...a: never[]) => unknown) => (this: Phone, ...a: never[]) => unknown) => {
    const own = Object.getOwnPropertyDescriptor(PHONE, name)!;
    Object.defineProperty(PHONE, name, { ...own, value: make(own.value as never) });
    try {
      return problems(await run());
    } finally {
      Object.defineProperty(PHONE, name, own);
    }
  };
  const SURGE = "GET /driver/surge-map";
  const periodOf = (factor: number) => (old: (...a: never[]) => unknown) =>
    function (this: Phone, ...a: never[]) {
      const [e, from] = a as unknown as [CadenceEntry, number];
      return old.call(this as never, ...([e.id === SURGE ? { ...e, every: e.every * factor } : e, from] as never[]));
    };

  it("is red when one timer runs too slow", async () => {
    expect(await broken("startTimer", periodOf(1.05))).toEqual({ [`driver ${SURGE}`]: expect.stringMatching(/^\d+ too few/) });
  });
  it("is red when one timer runs too fast", async () => {
    expect(await broken("startTimer", periodOf(0.95))).toEqual({ [`driver ${SURGE}`]: expect.stringMatching(/^\d+ too many/) });
  });
  it("is red when one single call of a whole run is lost before it is sent", async () => {
    let n = 0;
    const out = await broken("send", (old) => function (this: Phone, ...a: never[]) {
      return (a[0] as unknown as string) === SURGE && ++n === 3 ? Promise.resolve({ status: 200 }) : old.call(this as never, ...a);
    });
    expect(out).toEqual({ [`driver ${SURGE}`]: expect.stringMatching(/^\d+ calls for \d+ ticks$/) });
  });
  it("is red when one single call of a whole run is sent twice", async () => {
    let n = 0;
    const out = await broken("send", (old) => function (this: Phone, ...a: never[]) {
      if ((a[0] as unknown as string) === SURGE && ++n === 3) void old.call(this as never, ...a);
      return old.call(this as never, ...a);
    });
    expect(out).toEqual({ [`driver ${SURGE}`]: expect.stringMatching(/^\d+ calls for \d+ ticks$/) });
  });
  it("is red when a timer never starts", async () => {
    const out = await broken("startTimer", (old) => function (this: Phone, ...a: never[]) {
      return (a[0] as unknown as CadenceEntry).id === SURGE ? undefined : old.call(this as never, ...a);
    });
    expect(out).toEqual({ [`driver ${SURGE}`]: expect.stringMatching(/^ran 0 ms/) });
  });

  const one = (edge: number, visits: { end: number; sent: number }[]) => {
    const c = new TimerCheck(edge);
    let ms = 0;
    let sent = 0;
    for (const v of visits) {
      c.stopped("driver", SURGE, { from: 0, ...v });
      ms += v.end;
      sent += v.sent;
    }
    return c.report(new Map([["driver|online_idle", ms]]), new Map([[`driver|online_idle|${SURGE}`, sent]]))[`driver ${SURGE}`]!;
  };
  it("does not let one too many in a visit hide one too few in another", () => {
    const r = one(0, [{ end: 130_000, sent: 1 }, { end: 130_000, sent: 3 }]);
    expect(r.sent).toBe(r.due);
    expect(r.problems).toEqual(["1 too few", "1 too many"]);
  });
  it("real clock: only the last tick, only when the visit ended within the edge, and never one too many", () => {
    expect(one(EDGE_MS, [{ end: 120_000 + EDGE_MS - 1, sent: 1 }])).toMatchObject({ edge: 1, problems: [] });
    expect(one(EDGE_MS, [{ end: 120_000 + EDGE_MS, sent: 1 }]).problems).toEqual(["1 too few"]);
    expect(one(EDGE_MS, [{ end: 120_010, sent: 0 }]).problems).toEqual(["2 too few"]);
    expect(one(EDGE_MS, [{ end: 120_010, sent: 3 }]).problems).toEqual(["1 too many"]);
  });
  it("is red for calls sent in a state where the app does not send them", () => {
    const c = new TimerCheck();
    c.stopped("driver", SURGE, { from: 0, end: 61_000, sent: 1 });
    expect(c.report(new Map([["driver|online_idle", 61_000]]), new Map([[`driver|on_trip|${SURGE}`, 1]]))[`driver ${SURGE}`]!.problems).toEqual(["1 sent in on_trip, where the app does not send it"]);
  });
  it("the drivers and the riders are both checked by the same phone code", () => {
    expect(Object.getPrototypeOf(DriverPhone.prototype)).toBe(PHONE);
  });
});
