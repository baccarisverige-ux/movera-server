import { RoadSet } from "../../src/maps/roads/graph.js";
import { haversineKm } from "../../src/maps/routing.js";
import { vehicleKey } from "../../src/riders/nearby.js";
import { NearbyRoads, type FreeCarRow, type ShownCar } from "../../src/riders/nearbyRoads/engine.js";
import { GoogleRoadsFallback } from "../../src/riders/nearbyRoads/googleRoads.js";
import { MAP_CARS_DEFAULTS, type MapCarsSettings } from "../../src/riders/nearbyRoads/settings.js";
import { CENTRE, fixtureGraph } from "./roadFixture.js";

/** Map cars on roads: helpers for the engine tests (the made-up fixture town, a fixed secret, the contract's 100–200 m band). */
export const SECRET = "nearby-roads-test-secret".padEnd(48, "r");
export const BAND = { min: 100, max: 200 };
/** A made-up Google key for the fake Google (put together here so no key-shaped text sits in the tests). */
export const FAKE_ROADS_KEY = ["AIza", "FAKE", "roads", "0123456789abcdefghij"].join("_");
export const NOON = new Date("2026-12-10T12:00:00Z");
export const GRAPH = fixtureGraph();
export const meters = (a: { lat: number; lng: number }, b: { lat: number; lng: number }): number => haversineKm(a, b) * 1000;
export const later = (from: Date, seconds: number): Date => new Date(from.getTime() + seconds * 1000);

/** The owner's defaults with the small-count rule off, so a test with one or two cars sees the ordinary rules. */
export const DENSE: MapCarsSettings = { ...MAP_CARS_DEFAULTS, sparseMinCars: 0 };
export const settingsWith = (over: Partial<MapCarsSettings>): MapCarsSettings => ({ ...DENSE, ...over });

/** An engine with the fixture town's roads (or none), as one server copy holds it. */
export function engine(options: { roads?: boolean; google?: GoogleRoadsFallback } = {}): NearbyRoads {
  const roads = new RoadSet(options.roads === false ? [] : [{ name: "fixture-town.bin", graph: GRAPH }]);
  return new NearbyRoads({ roads, loaded: [], problems: [], attribution: "© OpenStreetMap contributors" }, options.google ?? new GoogleRoadsFallback());
}

export const car = (id: string, at: { lat: number; lng: number }, options: { heading?: number | null; moving?: boolean } = {}): FreeCarRow => ({ driver_id: id, lat: at.lat, lng: at.lng, heading: options.heading === undefined ? null : options.heading, moving: options.moving ?? false });

/** One read of the town's cell. */
export function read(roads: NearbyRoads, rows: FreeCarRow[], now: Date, settings: MapCarsSettings = DENSE, cell = "town"): ShownCar[] {
  return roads.cellCars({ cell, rows, rowLimit: 120, centre: CENTRE, placeRadius: 6000, sparseRadius: 3000, secret: SECRET, now, settings, country: "SE", band: BAND, stableMinutes: 10, keyOf: (id) => vehicleKey(SECRET, id, now) });
}

/** A fake Google Roads: records every request, answers each point moved `shiftMeters` north (or what `answer` gives). */
export function fakeGoogle(options: { shiftMeters?: number; answer?: (points: { lat: number; lng: number }[]) => unknown; hang?: boolean; status?: number } = {}) {
  const requests: { url: string; headers: Record<string, string>; points: { lat: number; lng: number }[] }[] = [];
  const fetcher = (async (url: string | URL, init?: RequestInit) => {
    const text = String(url);
    const points = decodeURIComponent(new URL(text).searchParams.get("points") ?? "").split("|").filter(Boolean).map((p) => ({ lat: Number(p.split(",")[0]), lng: Number(p.split(",")[1]) }));
    requests.push({ url: text, headers: (init?.headers ?? {}) as Record<string, string>, points });
    if (options.hang) await new Promise<never>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    const body = options.answer ? options.answer(points) : { snappedPoints: points.map((p, i) => ({ location: { latitude: p.lat + (options.shiftMeters ?? 10) / 111_320, longitude: p.lng }, originalIndex: i, placeId: "x" })) };
    return new Response(JSON.stringify(body), { status: options.status ?? 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { requests, fetcher };
}
