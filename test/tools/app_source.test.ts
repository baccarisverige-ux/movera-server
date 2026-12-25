import { describe, expect, it } from "vitest";
import { compareWithApps, periodProblem } from "../../tools/loadtest/appSource.mjs";
import { CADENCES, type CadenceEntry } from "../../tools/loadtest/cadences.mjs";

/** The cadence table against the apps' own source: else the load test would prove the tool against itself only. */
const entry = (o: Partial<CadenceEntry> = {}): CadenceEntry => ({ id: "x", method: "GET", every: 15, source: "", constant: { file: "lib/a.dart", line: 2, name: "defaultEvery" }, ...o });
const file = (line: string) => `// one\n${line}\n`;

describe("every period = the constant in the app's source", () => {
  it("reads the constant at the named file and line", () => {
    expect(periodProblem(entry(), file("  static const defaultEvery = Duration(seconds: 15);"))).toBe("");
    expect(periodProblem(entry({ constant: { file: "lib/a.dart", line: 2, name: "this.every" } }), file("    this.every = const Duration(seconds: 15),"))).toBe("");
  });
  it.each<[string, CadenceEntry, string]>([
    ["another number", entry({ every: 45 }), "  static const defaultEvery = Duration(seconds: 15);"],
    ["another constant on that line", entry(), "  static const otherEvery = Duration(seconds: 15);"],
    ["the line moved", entry(), ""],
    ["a comment that only names it", entry(), "  // defaultEvery = Duration(seconds: 15)"],
    ["no constant named", entry({ constant: undefined }), "  static const defaultEvery = Duration(seconds: 15);"],
  ])("is red for: %s", (_name, e, line) => {
    expect(periodProblem(e, file(line))).not.toBe("");
  });
  it("every entry of the table names file, line and constant", () => {
    for (const e of Object.values(CADENCES).flatMap((app) => Object.values(app).flat())) expect(e.constant, e.id).toMatchObject({ file: expect.stringMatching(/^lib\/.+\.dart$/), line: expect.any(Number), name: expect.any(String) });
  });
  // The apps are other repositories, so this one needs their checkouts; live-location-load.mjs always does it before a run.
  const rider = process.env["LOADTEST_RIDER_APP"];
  const driver = process.env["LOADTEST_DRIVER_APP"];
  it.skipIf(!rider || !driver)("the table is what the apps do", () => {
    // 11 timers, and the two of location sharing, also when sharing is off.
    expect(compareWithApps({ rider: rider!, driver: driver! })).toMatchObject({ timers: 13, problems: [] });
  });
});
