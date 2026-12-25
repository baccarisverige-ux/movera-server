import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eastDeg, MID, roadWorld, type RoadWorld } from "../support/roadLines171.js";
import { call } from "../support/world.js";

/**
 * LOC-5 for the driver's road line (contract.json#sendAge.width): no Google call from a place that is not the car's. Only
 * wide places heard, or a good place older than dispatch's limit (drivers/fixAge.ts) = no position: the stored line.
 */
let w: RoadWorld;
beforeAll(async () => {
  w = await roadWorld();
});
afterAll(async () => w?.close());
beforeEach(async () => w.reset());

const OFF = { lat: MID.lat, lng: MID.lng + eastDeg(400) };
async function send(at: { lat: number; lng: number }, accuracy: number): Promise<void> {
  const res = await call(w.app, "POST", "/driver/location", w.driver.headers, { fixes: [{ ...at, accuracy, measuredAt: w.clock.now.toISOString(), ageAtSendMs: 0 }] });
  expect(res.statusCode, res.body).toBe(200);
}

describe("GET /routes/driving and the stored place", () => {
  it("only a wide place was ever heard, 400 m beside the line: the stored line, no Google call", async () => {
    await w.accepted();
    w.wait(61);
    await w.database.db.deleteFrom("driver_locations").where("driver_id", "=", w.driver.id).execute();
    await send(OFF, 3000);
    w.google.calls = 0;
    expect((await w.nav(OFF)).source).toBe("stored");
    expect(w.google.calls).toBe(0);
  });

  it("the good place is 6 minutes old and only wide ones came after it: the stored line, no Google call", async () => {
    await w.accepted();
    await send(OFF, 5);
    for (let i = 0; i < 6; i++) {
      w.wait(60);
      await send(OFF, 3000);
    }
    w.google.calls = 0;
    expect((await w.nav(OFF)).source).toBe("stored");
    expect(w.google.calls).toBe(0);
  });

  it("a good place one minute old and a wide one after it: the new line from the good place, as before", async () => {
    await w.accepted();
    await send(OFF, 5);
    w.wait(61);
    await send(MID, 3000);
    w.google.calls = 0;
    expect((await w.nav(OFF)).source).toBe("google");
    expect(w.google.calls).toBe(1);
  });
});
