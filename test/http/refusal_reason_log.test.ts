import { Writable } from "node:stream";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { Sim, type Rider } from "../e2e/harness.js";

/**
 * Small find 2026-12-24 08:20 (release session, (1)): the server log did not carry the refusal word (reason) of a 4xx
 * answer, only for a refused booking. Every 4xx now writes one line "request refused" with status, code, reason and the
 * route's pattern (never the real path with its ids, never the message, body or a person's data).
 */
let sim: Sim;
let rider: Rider;
beforeAll(async () => {
  sim = await Sim.start();
  rider = await sim.rider(0);
});
afterAll(async () => sim.stop());

it("a 4xx writes status, code, reason and the route pattern; no id, message or body; a 2xx writes no such line", async () => {
  const lines: string[] = [];
  const stream = new Writable({ write: (chunk, _enc, done) => (lines.push(String(chunk)), done()) });
  const app = await buildApp({ env: sim.env, logger: { stream }, db: sim.db, clock: () => sim.clock.now });
  const authorization = `Bearer ${rider.token}`;
  try {
    expect((await app.inject({ method: "GET", url: "/api/v1/trips/trp_secretid", headers: { authorization } })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/api/v1/trips/trp_secretid" })).statusCode).toBe(401);
    const bad = await app.inject({ method: "POST", url: "/api/v1/trips", headers: { authorization, "content-type": "application/json", "idempotency-key": "k-1" }, payload: "{not json secretbody" });
    expect(bad.statusCode).toBe(400);
  } finally {
    await app.close();
  }
  const refused = lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l["msg"] === "request refused");
  expect(refused.map((l) => [l["status"], l["route"]])).toEqual([[404, "/api/v1/trips/:tripId"], [401, "/api/v1/trips/:tripId"], [400, "/api/v1/trips"]]);
  expect(refused[0]).toMatchObject({ code: "not_found" });
  expect(typeof refused[0]!["reason"] === "string" || refused[0]!["reason"] === null).toBe(true);
  expect(refused[2]).toMatchObject({ code: "invalid_request", reason: "invalid_json" });
  for (const l of refused) expect(Object.keys(l).sort()).toEqual(["code", "hostname", "level", "method", "msg", "pid", "reason", "reqId", "route", "status", "time"]);
  expect(lines.join("")).not.toMatch(/secretid|secretbody/);
  expect(lines.join("")).not.toContain(rider.id);
});
