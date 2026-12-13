import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forgetLiveDocuments } from "../../src/config/service.js";
import type { LatLng, Router } from "../../src/maps/routing.js";
import { Sim, type Json } from "./harness.js";

/**
 * v0.18.222 (contract.json#pickupLock.setting, PICKUP-LOCK-S proof): with PricingDocument.pickupLock.meters = 0 every
 * POST /quotes answer is the answer of the server before v0.18.222, byte for byte. The answers below were RECORDED on
 * server main 955cd72 (PICKUP_LOCK_RECORD=<file> writes them; main has no pickupLock setting, so nothing is published
 * there) and are pinned in recorded/pickup_lock_meters0_main_955cd72.json. Here the same requests, with meters 0
 * published, must give the same status and the same JSON text; only the random quoteId is taken out (the clock is fixed).
 */

const RECORDED = new URL("./recorded/pickup_lock_meters0_main_955cd72.json", import.meta.url);
const RECORD_TO = process.env["PICKUP_LOCK_RECORD"];
const ROOT_AT = new Date("2026-12-13T10:00:00Z");
const ROOT_PICKUP = { lat: 59.33, lng: 18.06 };
const DROPOFF = { lat: 59.35, lng: 18.08 };
/** The fixture's new pins (fixtures/pickup_lock.json), in and beyond the 300 m circle. */
const PINS = [
  { lat: 59.331349, lng: 18.06 },
  { lat: 59.330899, lng: 18.06 },
  { lat: 59.330719, lng: 18.06 },
  { lat: 59.33, lng: 18.06 },
  { lat: 59.332878, lng: 18.06 },
  { lat: 59.334047, lng: 18.06 },
];

const router: Router = {
  async route(points: LatLng[]) {
    const distanceMeters = 8000 + Math.round((points[0]!.lat - ROOT_PICKUP.lat) * 1e6);
    return { distanceMeters, durationSeconds: Math.round(distanceMeters / 7.4), source: "osrm" as const };
  },
};

let sim: Sim;

/** The answer as text, without the random quoteId (everything else is fixed by the clock and the route). */
const text = (res: { status: number; body: Json }) => JSON.stringify({ status: res.status, body: JSON.parse(JSON.stringify(res.body, (key, value) => (key === "quoteId" || key === "requestId" ? undefined : value))) });

beforeAll(async () => {
  sim = await Sim.start({ router, now: ROOT_AT });
}, 60_000);
afterAll(async () => {
  await sim.stop();
});

describe("pickupLock.meters 0 = the answers of main, byte for byte", () => {
  it("the same requests give the recorded answers", async () => {
    const rider = await sim.rider(0);
    if (RECORD_TO === undefined) {
      // The radius 0 in the pricing document that prices Stockholm (the country standard when the zone has none).
      const owner = await sim.owner();
      sim.clock.now = ROOT_AT;
      const probe = await rider.quote({ pickup: ROOT_PICKUP, dropoff: DROPOFF, stops: [], categoryIds: ["economy"] });
      const scope = (await sim.db.selectFrom("quotes").select(["zone_id", "pricing_scope"]).where("quote_id", "=", probe.body["quotes"][0]["quoteId"]).executeTakeFirstOrThrow()).pricing_scope ?? "Z001";
      await sim.publish(owner, "pricing", scope.startsWith("standard-") ? scope.slice(9) : scope, (d) => ({ ...d, pickupLock: { meters: 0 } }));
      forgetLiveDocuments();
    }
    const answers: string[] = [];
    sim.clock.now = ROOT_AT;
    const root = await rider.quote({ pickup: ROOT_PICKUP, dropoff: DROPOFF, stops: [] });
    expect(root.status).toBe(201);
    answers.push(text(root));
    const rootId = (root.body["quotes"] as Json[])[0]!["quoteId"] as string;
    sim.clock.now = new Date(ROOT_AT.getTime() + 120_000);
    for (const pin of PINS) answers.push(text(await rider.quote({ pickup: pin, dropoff: DROPOFF, stops: [], lockFromQuoteId: rootId })));
    answers.push(text(await rider.quote({ pickup: PINS[0], dropoff: DROPOFF, stops: [], categoryIds: ["economy", "xl"], lockFromQuoteId: rootId })));
    answers.push(text(await rider.quote({ pickup: PINS[0], dropoff: DROPOFF, stops: [], lockFromQuoteId: "qte_unknown" })));
    if (RECORD_TO !== undefined) {
      writeFileSync(RECORD_TO, `${JSON.stringify(answers.map((a) => JSON.parse(a)), null, 1)}\n`);
      return;
    }
    expect(existsSync(RECORDED)).toBe(true);
    const recorded = (JSON.parse(readFileSync(RECORDED, "utf8")) as unknown[]).map((a) => JSON.stringify(a));
    expect(answers.length).toBe(recorded.length);
    for (let i = 0; i < answers.length; i++) expect(answers[i], `request ${i}`).toBe(recorded[i]);
  });
});
