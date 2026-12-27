import { afterEach, describe, expect, it } from "vitest";
import { KEPT_KEYS } from "../../src/config/keptKeys.js";
import { contract } from "../../src/contract/contract.js";
import { readEnv } from "../../src/env.js";
import { insideTurnArea, TURN_AREAS } from "../../src/maps/ownTurns/areas.js";
import { OwnRouteServer } from "../../src/maps/ownTurns/server.js";
import { ownTurnsOnIn, ownTurnsProblem } from "../../src/maps/ownTurns/settings.js";
import { OWN_LINE_GUARD_METERS } from "../../src/maps/ownTurns/answer.js";
import { stepForDriver } from "../../src/maps/ownTurns/steps.js";
import { fakeRouteServer, type FakeRouteServer } from "../support/fakeRouteServer.js";

/** contract.json#ownTurns, the parts on their own: the areas, the steps, the address and the ask. */
const step = (name: string, more: Record<string, unknown> = {}) => ({
  name, distance: 466, duration: 27.6, weight: 27.6, mode: "driving", pronunciation: name, driving_side: "right",
  geometry: { type: "LineString", coordinates: [[10.189, 36.8], [10.193, 36.801]] },
  maneuver: { type: "exit roundabout", modifier: "slight right", exit: 2, bearing_before: 30, bearing_after: 66, location: [10.189114, 36.800349] },
  intersections: [{ location: [10.189114, 36.800349], bearings: [0, 75], entry: [true, true], in: 2, out: 1, classes: ["motorway"], lanes: [{ valid: true, indications: ["none"] }] }],
  ...more,
});

describe("street names are never in Arabic letters", () => {
  it("an Arabic name goes out empty; the step, its turn and its length stay", () => {
    const out = stepForDriver(step("شارع الحبيب بورقيبة"));
    expect(out).toMatchObject({ name: "", distance: 466, maneuver: { type: "exit roundabout", modifier: "slight right", exit: 2, location: [10.189114, 36.800349] } });
  });
  it.each(["Avenue Habib Bourguiba", "Rue de l’Église", "Södertäljevägen", "Place d'Armes (N° 3) – œuvre", "Åsögatan 12", "E 4;E 20", ""])("%s goes out unchanged", (name) => {
    expect(stepForDriver(step(name))["name"]).toBe(name);
  });
  it("a name in two scripts is emptied whole", () => {
    expect(stepForDriver(step("Route Nationale 1 / الطريق الوطنية 1"))["name"]).toBe("");
  });
  it("Arabic-Indic digits are emptied too (the boss, 26 Dec 20:11 UTC); Latin digits stay", () => {
    for (const text of ["Route ١", "RN ۹", "٣"]) expect(stepForDriver(step(text))["name"]).toBe("");
    expect(stepForDriver(step("Rue X", { ref: "C ٢٠" }))["ref"]).toBe("");
    expect(stepForDriver(step("RN 9"))["name"]).toBe("RN 9");
  });
  it("any other script too, and every text a driver could read", () => {
    const out = stepForDriver(step("Проспект", { ref: "ط و 1", destinations: "تونس", exits: "ب" }));
    expect(out).toMatchObject({ name: "", ref: "", destinations: "", exits: "" });
    expect(stepForDriver(step("Rue X", { ref: "RN9", destinations: "Tunis, Ariana", exits: "12" }))).toMatchObject({ ref: "RN9", destinations: "Tunis, Ariana", exits: "12" });
  });
  it("only what the driver app reads goes out: no seconds, no weight, no pronunciation", () => {
    const out = stepForDriver(step("Rue X"));
    expect(Object.keys(out).sort()).toEqual(["distance", "driving_side", "geometry", "intersections", "maneuver", "name"]);
    expect(out["intersections"]).toEqual([{ classes: ["motorway"], lanes: [{ valid: true, indications: ["none"] }] }]);
    expect(Object.keys(out["maneuver"] as object).sort()).toEqual(["bearing_after", "bearing_before", "exit", "location", "modifier", "type"]);
  });
});

describe("the three areas", () => {
  const paris = { lat: 48.8566, lng: 2.3522 }, provins = { lat: 48.5594, lng: 3.299 }, stockholm = { lat: 59.3326, lng: 18.0649 }, norrtalje = { lat: 59.758, lng: 18.705 }, tunis = { lat: 36.8065, lng: 10.1815 }, benArous = { lat: 36.7531, lng: 10.2189 }, ariana = { lat: 36.8625, lng: 10.1956 };
  it("the whole Île-de-France, the whole Stockholms län, and Tunis, Ben Arous and Ariana", () => {
    expect(TURN_AREAS).toHaveLength(3);
    for (const pair of [[paris, provins], [stockholm, norrtalje], [tunis, benArous, ariana]]) expect(insideTurnArea(pair)).toBe(true);
  });
  it("one point outside, or two areas, is outside; so is a place inside the box but outside the border", () => {
    const uppsala = { lat: 59.8586, lng: 17.6389 }, sfax = { lat: 34.74, lng: 10.76 }, chartres = { lat: 48.4439, lng: 1.489 }, beauvais = { lat: 49.4295, lng: 2.0807 };
    for (const list of [[stockholm, uppsala], [tunis, sfax], [paris, chartres], [paris, beauvais], [paris, stockholm], [tunis, paris]]) expect(insideTurnArea(list)).toBe(false);
    expect(insideTurnArea([])).toBe(false);
  });
});

describe("the guard distance", () => {
  it("is the rider map's own 200 m (contract.json#googleRoadLines.rider), one constant", () => {
    expect(OWN_LINE_GUARD_METERS).toBe(200);
    expect((contract as unknown as { googleRoadLines: { rider: string } }).googleRoadLines.rider).toContain(`more than ${OWN_LINE_GUARD_METERS} m from the line`);
  });
});

describe("the setting and the address", () => {
  it("ownTurns is { on } and nothing else; missing is fine", () => {
    for (const ok of [{}, { ownTurns: { on: true } }, { ownTurns: { on: false } }]) expect(ownTurnsProblem(ok)).toBeNull();
    for (const bad of [{ ownTurns: true }, { ownTurns: {} }, { ownTurns: { on: "yes" } }, { ownTurns: null }]) expect(ownTurnsProblem(bad)).toContain("ownTurns");
  });
  it("missing or { on: true } is ON; only { on: false } is OFF", () => {
    expect(ownTurnsOnIn({})).toBe(true);
    expect(ownTurnsOnIn({ ownTurns: { on: true } })).toBe(true);
    expect(ownTurnsOnIn({ ownTurns: { on: false } })).toBe(false);
    expect(ownTurnsOnIn(null)).toBe(true);
  });
  it("is a kept key: another screen's save that leaves it out does not wipe it", () => {
    expect(KEPT_KEYS.dispatch).toContain("ownTurns");
    expect((contract as unknown as { configDocs: { keptKeys: { dispatch: string[] } } }).configDocs.keptKeys.dispatch.every((k) => KEPT_KEYS.dispatch!.includes(k))).toBe(true);
  });
  it("the address has its own name; empty is not set; the old name does not count", () => {
    const env = { MOVERA_ENV: "development", DATABASE_URL: "postgres://x@127.0.0.1/x" };
    expect(readEnv({ ...env, OWN_ROUTES_URL: "http://routes.test:5000" }).OWN_ROUTES_URL).toBe("http://routes.test:5000");
    expect(readEnv({ ...env, OWN_ROUTES_URL: " " }).OWN_ROUTES_URL).toBeUndefined();
    expect(readEnv({ ...env, OSRM_URL: "http://old.test" }).OWN_ROUTES_URL).toBeUndefined();
  });
});

describe("the ask of the own route server", () => {
  let fake: FakeRouteServer | undefined;
  afterEach(async () => {
    await fake?.close();
    fake = undefined;
  });
  const points = [{ lat: 59.3443, lng: 18.0649 }, { lat: 59.3326, lng: 18.0649 }];

  it("after 5 failures in a row it is not asked for 60 s, then one ask tries; the log has no place, no name and no address", async () => {
    fake = await fakeRouteServer();
    const lines: unknown[] = [];
    let now = 1_000_000;
    const server = new OwnRouteServer(fake.url, { log: { warn: (...a) => lines.push(a), info: (...a) => lines.push(a) }, now: () => now });
    fake.state.mode = "error";
    for (let i = 0; i < 8; i++) expect(await server.route(points)).toBeNull();
    expect(fake.state.asks).toHaveLength(5);
    now += 60_000;
    fake.state.mode = "ok";
    expect(await server.route(points)).not.toBeNull();
    expect(await server.route(points)).not.toBeNull();
    expect(fake.state.asks).toHaveLength(7);
    const text = JSON.stringify(lines);
    expect(lines.length).toBeGreaterThan(0);
    for (const part of ["59.3", "18.06", "Sveav", "127.0.0.1", fake.url]) expect(text).not.toContain(part);
  });

  it("a place without a road near it is an answer, not a failure: the next ask still goes out", async () => {
    fake = await fakeRouteServer();
    const server = new OwnRouteServer(fake.url, {});
    fake.state.mode = "no_segment";
    for (let i = 0; i < 7; i++) expect(await server.route(points)).toBeNull();
    expect(fake.state.asks).toHaveLength(7);
  });

  it("waits half a second at most", async () => {
    fake = await fakeRouteServer();
    fake.state.mode = "hang";
    const from = performance.now();
    expect(await new OwnRouteServer(fake.url, {}).route(points)).toBeNull();
    const took = performance.now() - from;
    expect(took).toBeGreaterThan(450);
    expect(took).toBeLessThan(1500);
  });
});
