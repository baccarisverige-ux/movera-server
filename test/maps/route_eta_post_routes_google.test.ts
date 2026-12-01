import { TEST_CODE } from "../../src/auth/service.js";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { seedTestPhones, TEST_PHONES } from "../../src/auth/testPhones.js";
import { readEnv } from "../../src/env.js";
import type { LatLng, RouteLeg, Router } from "../../src/maps/routing.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

// route-eta-2026-12-01 (owner 2026-12-01: "the route must ALWAYS be a real road route, never a straight line"):
// POST /routes asks the Google router (road-line budget) for the road line, once per leg (cache).
const A = { lat: 59.3293, lng: 18.0686 };
const B = { lat: 59.3401, lng: 18.0502 };
const SECRET = "route-eta-post-routes-secret".padEnd(48, "r");
let database: TestDatabase;
let app: FastifyInstance;
let rider: Record<string, string>;
const asked: unknown[] = [];

const google: Router = {
  async route(points: LatLng[], options?: unknown): Promise<RouteLeg> {
    asked.push(options);
    const a = points[0]!;
    const b = points[points.length - 1]!;
    const shape = [a, { lat: a.lat + 0.004, lng: a.lng - 0.002 }, { lat: b.lat - 0.003, lng: b.lng + 0.004 }, b];
    return { distanceMeters: 2500, durationSeconds: 420, source: "google", points: shape, polyline: "x" };
  },
};
const estimate: Router = { route: async (points) => ({ distanceMeters: 1, durationSeconds: 1, source: "estimate", points }) };

beforeAll(async () => {
  database = await freshDatabase();
  await seedTestPhones(database.db);
  const env = readEnv({ MOVERA_ENV: "staging", DATABASE_URL: database.url, JWT_SECRET: SECRET });
  app = await buildApp({ env, logger: false, db: database.db, router: estimate, traffic: google });
  const challenge = await app.inject({ method: "POST", url: "/api/v1/auth/otp/request", payload: { phone: TEST_PHONES[0]!, app: "rider" } });
  const verify = await app.inject({ method: "POST", url: "/api/v1/auth/otp/verify", payload: { phone: TEST_PHONES[0]!, sessionId: challenge.json().sessionId, code: TEST_CODE } });
  rider = { authorization: `Bearer ${verify.json().accessToken}` };
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

describe("POST /routes: a real road line", () => {
  it("answers the Google road line (more than 2 points), once per leg", async () => {
    const ask = () => app.inject({ method: "POST", url: "/api/v1/routes", headers: { ...rider, "content-type": "application/json" }, payload: { mode: "driving", from: A, to: B } });
    const first = await ask();
    expect(first.statusCode).toBe(200);
    expect(first.json().points.length).toBeGreaterThan(2);
    expect(first.json().provider).toBe("google");
    const second = await ask();
    expect(second.json().points).toEqual(first.json().points);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ budget: { kind: "road_line" } });
  });
});
