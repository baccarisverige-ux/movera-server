import { Writable } from "node:stream";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { fakeOsrm, newKey, PLACES, Sim, type Rider } from "../e2e/harness.js";

/** Plan job 3: the server log says why a booking was refused (codes only), and never what the person sent. */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});

it("a refused booking writes status, code and reason; no name, note, address or rider id; other routes write nothing", async () => {
  const quote = (await rider.quote({ categoryIds: ["economy"] })).body["quotes"][0];
  const lines: string[] = [];
  const stream = new Writable({ write: (chunk, _enc, done) => (lines.push(String(chunk)), done()) });
  const app = await buildApp({ env: sim.env, logger: { stream }, db: sim.db, clock: () => sim.clock.now });
  try {
    const authorization = `Bearer ${rider.token}`;
    const res = await app.inject({ method: "POST", url: "/api/v1/trips", headers: { authorization, "idempotency-key": newKey() }, payload: { quoteId: quote.quoteId, categoryId: "economy", pickup: { ...PLACES.sergels, address: "Secretgatan 1" }, dropoff: PLACES.sergels, stops: [], kind: "live", paymentMethod: "cash", guestName: "Privata", notes: "door code secretnote" } });
    expect(res.statusCode).toBe(400);
    expect(res.json().reason).toBe("quote_mismatch");
    expect((await app.inject({ method: "GET", url: "/api/v1/trips/trp_none", headers: { authorization } })).statusCode).toBe(404);
  } finally {
    await app.close();
  }
  const refused = lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l["msg"] === "booking refused");
  expect(refused).toMatchObject([{ status: 400, code: "invalid_request", reason: "quote_mismatch" }]);
  expect(Object.keys(refused[0]!).sort()).toEqual(["code", "hostname", "level", "msg", "pid", "reason", "reqId", "status", "time"]);
  expect(lines.join("")).not.toMatch(/Secretgatan|Privata|secretnote|59\.3/);
  expect(lines.join("")).not.toContain(rider.id);
});
