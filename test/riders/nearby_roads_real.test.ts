import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadRoads } from "../../src/maps/roads/load.js";
import { vehicleKey } from "../../src/riders/nearby.js";
import { NearbyRoads } from "../../src/riders/nearbyRoads/engine.js";
import { BAND, car, DENSE, later, meters, NOON, SECRET } from "../support/nearbyRoads.js";

/**
 * Map cars on roads on the REAL road files of the service zones (data/roads: Stockholm county, the Paris zone,
 * Greater Tunis): cars standing and driving all over each city are shown on a road, 100–200 m from the real car,
 * with a heading. (The rules themselves are tested on the fixture town in nearby_roads_privacy / _rules.)
 */
const load = loadRoads(fileURLToPath(new URL("../../data/roads/", import.meta.url)));
const CITIES = [
  { name: "Stockholm", country: "SE", centre: { lat: 59.3326, lng: 18.0649 } },
  { name: "Paris", country: "FR", centre: { lat: 48.8566, lng: 2.3522 } },
  { name: "Tunis", country: "TN", centre: { lat: 36.8065, lng: 10.1815 } },
];

describe("cars on the real roads of the three service zones", () => {
  for (const city of CITIES) {
    it(`${city.name}: every placed car is on a road, 100–200 m away, with a heading; almost every car can be placed`, () => {
      const graph = load.roads.at(city.centre)!;
      expect(graph).not.toBeNull();
      let seed = city.name.length * 7919;
      const random = (): number => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
      let asked = 0;
      let shownCount = 0;
      for (let i = 0; i < 400; i++) {
        // A real spot: a point within about 4 km of the centre, moved onto its nearest street, then 3 m aside.
        const near = graph.nearest({ lat: city.centre.lat + (random() - 0.5) * 0.07, lng: city.centre.lng + (random() - 0.5) * 0.11 }, 150);
        if (near === null) continue;
        const real = { lat: near.lat + 3 / 111_320, lng: near.lng };
        asked += 1;
        const moving = i % 2 === 0;
        const now = later(NOON, (i % 50) * 600);
        const roads = new NearbyRoads(load);
        const [shown] = roads.cellCars({ cell: "c", rows: [car(`drv_real_${i}`, real, { moving, heading: moving ? Math.floor(random() * 360) : null })], rowLimit: 120, centre: real, placeRadius: 6000, sparseRadius: 3000, secret: SECRET, now, settings: DENSE, country: city.country, band: BAND, stableMinutes: 10, keyOf: (id) => vehicleKey(SECRET, id, now) });
        if (shown === undefined) continue;
        shownCount += 1;
        expect(meters(real, shown)).toBeGreaterThanOrEqual(BAND.min);
        expect(meters(real, shown)).toBeLessThanOrEqual(BAND.max);
        expect(graph.nearest(shown, 20)!.meters).toBeLessThan(1.5);
        expect(shown.heading).toBeGreaterThanOrEqual(0);
        expect(shown.heading).toBeLessThan(360);
        if (!moving) expect(shown.trail).toBeUndefined();
      }
      // (Tunis has its lake and the sea inside the sampled box, so fewer spots lie near a street.)
      expect(asked).toBeGreaterThan(200);
      // Left out: cars whose street ends blind both ways with no other road near (always on a road, or not shown).
      expect(shownCount / asked).toBeGreaterThan(0.9);
    });
  }
});
