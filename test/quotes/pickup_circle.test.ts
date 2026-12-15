import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { circleBooking } from "../../src/quotes/pickupLock.js";

/**
 * v0.18.222 amended 2026-12-14 (contract.json#pickupLock.circle; owner order "On set location, put like circle of 300
 * meters ... It only make a call after 300 meters"): POST /trips books the SAME quote at a pin moved within the quote's
 * circle and in the same price area; otherwise quote_mismatch with a pickupLock detail. Replayed on
 * fixtures/pickup_lock.json#circle (the e2e proof is test/e2e/47_pickup_circle_booking.test.ts).
 */

type Pin = { lat: number; lng: number };
const FIXTURE = JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/pickup_lock.json`, "utf8")) as {
  circle: {
    quote: { pickup: Pin; pickupLockMeters: number; zoneId: string; pickupInAirportZone: boolean };
    cases: Array<{ name: string; pin: Pin; zoneId: string; pickupInAirportZone: boolean; pickupLockMeters?: number; expect: { booking: "booked" | "quote_mismatch"; details?: string[] } }>;
  };
};
const Q = FIXTURE.circle.quote;

describe("fixtures/pickup_lock.json#circle, booking decision by decision", () => {
  for (const c of FIXTURE.circle.cases) {
    it(c.name, () => {
      const got = circleBooking(
        { origin: Q.pickup, meters: c.pickupLockMeters ?? Q.pickupLockMeters, zoneId: Q.zoneId, pickupInAirportZone: Q.pickupInAirportZone },
        { pickup: c.pin, zoneId: c.zoneId, zoneOpen: true, pickupInAirportZone: c.pickupInAirportZone },
      );
      if (c.expect.booking === "booked") expect(got).toMatchObject({ ok: true });
      else expect(got).toEqual({ ok: false, why: c.expect.details![0]!.slice("pickupLock:".length) });
    });
  }
  it("a closed zone at the pin is never booked", () => {
    expect(circleBooking({ origin: Q.pickup, meters: 300, zoneId: Q.zoneId, pickupInAirportZone: false }, { pickup: { lat: 59.3309, lng: 18.06 }, zoneId: Q.zoneId, zoneOpen: false, pickupInAirportZone: false })).toEqual({ ok: false, why: "zone" });
  });
});
