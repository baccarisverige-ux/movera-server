import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { bookAndAccept, drive, fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "./harness.js";

/**
 * JOB 23, PROOF ONLY (red on purpose, never merged): the cleaning / damage fee.
 * The owner's answers: 2026-12-14 (real cost; the driver sends photo + receipt, support approves, the rider is charged),
 * 2026-12-15 (Sweden at most 2,000 kr), 2026-12-16 Q12 (France at most 150 EUR, admin setting) and Q13 (the rider has 7
 * days to object). GUARD tests are green: they show the way to the red line works, so red is the missing feature.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let driver: Driver;
let owner: Admin;
let tripId: string;
let paid: Json;

const sek = (amountMinor: number) => ({ amountMinor, currency: "SEK" });
const eur = (amountMinor: number) => ({ amountMinor, currency: "EUR" });

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
  driver = await sim.driver(1, PLACES.nearSergels);
  owner = await sim.owner();
  ({ tripId } = await bookAndAccept(sim, rider, driver));
  await drive(driver, tripId, "in_trip");
  await sim.advance(18 * 60);
  await driver.moveTo(PLACES.medborgar);
  const done = await driver.command(tripId, "complete");
  if (done.status !== 200) throw new Error(`complete ${done.status} ${JSON.stringify(done.body)}`);
  paid = await owner.get(`/admin/trips/${tripId}`).then((r) => r.body);
}, 90_000);
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});

type Op = { path: string; method: string; actors: string[]; text: string };
const operations = (): Op[] => {
  const doc = parse(readFileSync("contracts/openapi.yaml", "utf8")) as { paths: Record<string, Record<string, { operationId?: string; summary?: string; "x-actor"?: string[] }>> };
  return Object.entries(doc.paths).flatMap(([path, methods]) =>
    Object.entries(methods).filter(([, op]) => typeof op === "object" && op !== null && "operationId" in op)
      .map(([method, op]) => ({ path, method, actors: op["x-actor"] ?? [], text: `${path} ${op.operationId} ${op.summary ?? ""}` })));
};
const CLAIM = /clean|damage|soil/i;

describe("job 23: the driver asks", () => {
  it("GUARD: the driver can write a plain support ticket about this trip", async () => {
    const res = await driver.post("/support/tickets", { tripId, category: "help", subject: "Car dirty", text: "The back seat is dirty." });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  });

  it("C1: the contract has a driver call to ask for a cleaning or damage fee", () => {
    const ops = operations();
    expect(ops.length).toBeGreaterThan(200);
    expect(ops.filter((o) => o.actors.includes("driver") && CLAIM.test(o.text)).map((o) => o.text)).not.toEqual([]);
  });

  it("C2: a photo sent with the driver's ticket reaches support", async () => {
    const photo = { fileName: "seat.jpg", contentType: "image/jpeg", data: "/9j/4AAQSkZJRg==" };
    const res = await driver.post("/support/tickets", { tripId, category: "help", subject: "Car dirty", text: "See photo.", photos: [photo] });
    // Accepted (unknown field) but dropped: nothing about a photo is kept or shown.
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const seen = await owner.get(`/admin/tickets/${res.body["ticketId"]}`);
    expect(seen.status).toBe(200);
    expect(JSON.stringify(seen.body)).toMatch(/seat\.jpg|photos|attachment/);
  });
});

describe("job 23: support says yes and the rider is charged", () => {
  it("C3: the contract's own way (fees.cleaningFee: 'Charged afterwards by an admin adjust') charges the rider", async () => {
    const fare = paid["fare"] as { amountMinor: number };
    const res = await owner.tripCommand(tripId, "adjust", { expectedVersion: paid["version"], fare: sek(fare.amountMinor + 30_000), reason: "Cleaning fee 300 kr" });
    expect(res.status, JSON.stringify({ code: res.body["code"], reason: res.body["reason"], message: res.body["message"] })).toBe(200);
  });

  it("C4: the contract has an admin call to approve a cleaning or damage fee", () => {
    expect(operations().filter((o) => o.actors.includes("admin") && CLAIM.test(o.text)).map((o) => o.text)).not.toEqual([]);
  });

  it("C5: the rider has a call to object (7 days)", () => {
    expect(operations().filter((o) => o.actors.includes("rider") && CLAIM.test(o.text)).map((o) => o.text)).not.toEqual([]);
  });
});

describe("job 23: the highest fee", () => {
  const save = async (zoneId: string, cleaningFee: Json) => {
    const draft = await owner.get(`/admin/config/pricing?zoneId=${zoneId}`);
    expect(draft.status, JSON.stringify(draft.body)).toBe(200);
    const { pickupLock: _served, ...document } = draft.body["document"] as Json;
    void _served;
    return owner.put("/admin/config/pricing", { expectedVersion: draft.body["version"], zoneId, document: { ...document, fees: { ...document["fees"], cleaningFee } } });
  };

  it("GUARD: Sweden 2,000 kr and France 150 EUR are saved", async () => {
    expect((await save("Z001", sek(200_000))).status).toBe(200);
    expect((await save("FR-PC", eur(15_000))).status).toBe(200);
  });
  it("C6: Sweden: the server refuses a cleaning fee above 2,000 kr", async () => {
    expect((await save("Z001", sek(200_100))).status).toBe(400);
  });
  it("C7: France: the server refuses a cleaning fee above 150 EUR", async () => {
    expect((await save("FR-PC", eur(15_100))).status).toBe(400);
  });
});
