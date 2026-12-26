import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { LatLng } from "../../src/maps/routing.js";

/**
 * A pretend route server on this machine for the driver's turns (contract.json#ownTurns). It answers in the shape of
 * OSRM's /route/v1/driving: one road from north to south, `east` metres east of ROAD_LNG, one step per piece of road. Its own metres and
 * seconds are numbers nobody could take for real ones, so a test sees at once when they get out.
 */
export const SERVER_METERS = 987_654;
export const SERVER_SECONDS = 123_456;
export const ROAD_LNG = 18.0649;
const eastDeg = (meters: number, lat: number) => meters / (111_320 * Math.cos((lat * Math.PI) / 180));

export type FakeMode = "ok" | "hang" | "error" | "no_segment" | "straight" | "empty" | "not_json";
export type FakeRouteServer = Awaited<ReturnType<typeof fakeRouteServer>>;

export async function fakeRouteServer() {
  const state = { mode: "ok" as FakeMode, east: 120, name: "Sveavägen", asks: [] as string[] };
  const waiting = new Set<() => void>();
  const server: Server = createServer((req, res) => {
    const url = req.url ?? "";
    state.asks.push(url);
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(typeof body === "string" ? body : JSON.stringify(body));
    };
    if (state.mode === "hang") return void waiting.add(() => res.destroy());
    if (state.mode === "error") return send(500, { code: "Error" });
    if (state.mode === "not_json") return send(200, "<html>");
    if (state.mode === "no_segment") return send(400, { code: "NoSegment", message: "Could not find a matching segment" });
    const points = url.split("?")[0]!.split("/").at(-1)!.split(";").map((pair) => pair.split(",").map(Number) as [number, number]);
    const pieces = points.slice(1).map((to, i) => {
      const from = points[i]!;
      if (state.mode === "straight") return [from, to];
      const road = ROAD_LNG + eastDeg(state.east, 59.3443);
      return [from, [road, from[1]] as [number, number], [road, to[1]] as [number, number], to];
    });
    const lineString = (coordinates: [number, number][]) => ({ type: "LineString", coordinates });
    const legs = pieces.map((piece) => ({
      distance: SERVER_METERS,
      duration: SERVER_SECONDS,
      weight: SERVER_SECONDS,
      summary: state.name,
      steps: [
        ...piece.slice(1).map((to, i) => ({
          name: state.name, pronunciation: state.name, ref: "E 4", destinations: "Södertälje", exits: "12", driving_side: "right", mode: "driving",
          distance: 321, duration: SERVER_SECONDS, weight: SERVER_SECONDS, geometry: lineString([piece[i]!, to]),
          maneuver: { type: i === 0 ? "depart" : "turn", modifier: "right", location: piece[i]!, bearing_before: 0, bearing_after: 90 },
          intersections: [{ location: piece[i]!, bearings: [90], entry: [true], out: 0, classes: ["motorway"], lanes: [{ valid: true, indications: ["right"] }] }],
        })),
        { name: state.name, distance: 0, duration: 0, weight: 0, mode: "driving", geometry: lineString([piece.at(-1)!, piece.at(-1)!]), maneuver: { type: "arrive", location: piece.at(-1)!, bearing_before: 90, bearing_after: 0 }, intersections: [] },
      ],
    }));
    const line = pieces.flatMap((piece, i) => (i === 0 ? piece : piece.slice(1)));
    send(200, { code: "Ok", routes: state.mode === "empty" ? [] : [{ distance: SERVER_METERS, duration: SERVER_SECONDS, weight: SERVER_SECONDS, geometry: lineString(line), legs }], waypoints: points.map((p) => ({ location: p, name: state.name, distance: 3 })) });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    state,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    reset: () => Object.assign(state, { mode: "ok", east: 120, name: "Sveavägen", asks: [] }),
    close: async () => {
      for (const end of waiting) end();
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}
