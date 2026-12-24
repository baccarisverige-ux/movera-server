import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FakeCodeSms } from "../support/smsSignIn.js";
import { bookAndAccept, fakeOsrm, newKey, PLACES, Sim, until, type Admin, type Driver, type Rider } from "./harness.js";

// R1 (owner 2026-12-24, PROOF-ORDER.md R1; red test by account 2 Fable 2, zz_audit_f3): a driver SOS whose contact SMS rows are saved "queued" but whose in-memory send never
// ran (the server stopped right after the save: deploy, restart, crash) is never sent by anything later.
const GPS = { lat: 59.3331, lng: 18.0651, accuracyM: 8, at: "2026-10-27T10:00:30Z" };
const CONTACTS = [{ name: "A", phone: "0701740645" }];

describe("audit f3: queued SOS contact SMS after a stop", () => {
  let sim: Sim;
  let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
  let rider: Rider;
  let a: Driver;
  let safety: Admin;
  const sender = new FakeCodeSms();
  beforeAll(async () => {
    osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
    sim = await Sim.start({ osrmUrl: osrm.url, signInSms: sender, env: { SOS_CONTACTS_SMS_SEND: "on" } });
    rider = await sim.rider(0);
    a = await sim.driver(1, PLACES.nearSergels);
    safety = await sim.admin("safety", ["Z001"]);
  });
  afterAll(async () => {
    await sim.stop();
    await osrm.close();
  });

  it("a queued row left by a stop is sent later (EXPECTED; red = never sent)", async () => {
    expect((await a.put("/driver/emergency-contacts", { items: CONTACTS })).status).toBe(200);
    const { tripId } = await bookAndAccept(sim, rider, a);
    const key = newKey("sos");
    const res = await a.post(`/driver/trips/${tripId}/sos`, { at: sim.clock.now.toISOString(), position: GPS }, key);
    expect(res.body["contactsSms"]).toMatchObject({ status: "queued" });
    const id = res.body["incidentId"] as string;
    expect(await until(async () => sender.sent.length === 1)).toBe(true);
    // The state a stop right after the commit leaves: the row queued, no provider, the case "queued", nothing sent.
    await sim.db.updateTable("sms_outbox").set({ status: "queued", provider: null, provider_ref: null, sent_at: null }).where("kind", "=", "sos_contact").execute();
    const inc = await sim.db.selectFrom("incidents").select("contacts_sms").where("incident_id", "=", id).executeTakeFirstOrThrow();
    await sim.db.updateTable("incidents").set({ contacts_sms: JSON.stringify({ ...(inc.contacts_sms as object), status: "queued", sent: undefined }) }).where("incident_id", "=", id).execute();
    sender.sent.length = 0;
    // The app retries with the same key (its answer was lost), and 30 minutes pass with every timer run.
    await a.post(`/driver/trips/${tripId}/sos`, { at: GPS.at, position: GPS }, key);
    await sim.advance(1800);
    const rows = await sim.db.selectFrom("sms_outbox").select("status").where("kind", "=", "sos_contact").execute();
    const shown = (await safety.get(`/admin/incidents/${id}`)).body["contactsSms"];
    console.log("AUDIT rows", JSON.stringify(rows), "case", JSON.stringify(shown), "sent", sender.sent.length);
    expect(sender.sent.length).toBe(1);
  });
});

describe("R1: the one-minute SOS SMS timer sends each row once", () => {
  let sim: Sim;
  let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
  let safety: Admin;
  const sender = new FakeCodeSms();
  beforeAll(async () => {
    osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
    sim = await Sim.start({ osrmUrl: osrm.url, signInSms: sender, env: { SOS_CONTACTS_SMS_SEND: "on" } });
    safety = await sim.admin("safety", ["Z001"]);
  });
  afterAll(async () => {
    await sim.stop();
    await osrm.close();
  });

  const sos = async (seat: 0 | 1 | 2) => {
    const rider = await sim.rider(seat);
    const driver = await sim.driver(seat, PLACES.nearSergels);
    expect((await driver.put("/driver/emergency-contacts", { items: CONTACTS })).status).toBe(200);
    const { tripId } = await bookAndAccept(sim, rider, driver);
    const res = await driver.post(`/driver/trips/${tripId}/sos`, { at: sim.clock.now.toISOString(), position: GPS }, newKey("sos"));
    expect(res.status).toBe(200);
    const id = res.body["incidentId"] as string;
    expect(await until(async () => sender.sent.length === 1)).toBe(true);
    return { id, tripId };
  };

  it("a normal SOS: the timer finds every row sent and sends nothing again; the case stays sent", async () => {
    sender.sent.length = 0;
    const { id } = await sos(2);
    expect(await until(async () => ((await safety.get(`/admin/incidents/${id}`)).body["contactsSms"] as { status?: string } | undefined)?.status === "sent")).toBe(true);
    await sim.advance(120);
    expect(sender.sent.length).toBe(1);
    expect((await safety.get(`/admin/incidents/${id}`)).body["contactsSms"]).toMatchObject({ status: "sent", sent: 1, contacts: 1 });
    expect(await sim.db.selectFrom("timers").select("timer_id").where("kind", "=", "sos_sms_left").where("ref_id", "=", id).execute()).toEqual([]);
  });

  it("a row claimed before a stop (its send may have gone out) is never sent again (fail closed)", async () => {
    sender.sent.length = 0;
    const { id } = await sos(1);
    // A stop in the middle of the send: the row is claimed (provider set) and still queued.
    await sim.db.updateTable("sms_outbox").set({ status: "queued", provider: "elks", provider_ref: null, sent_at: null }).where("kind", "=", "sos_contact").where("status", "=", "sent").execute();
    const inc = await sim.db.selectFrom("incidents").select("contacts_sms").where("incident_id", "=", id).executeTakeFirstOrThrow();
    await sim.db.updateTable("incidents").set({ contacts_sms: JSON.stringify({ ...(inc.contacts_sms as object), status: "queued", sent: undefined }) }).where("incident_id", "=", id).execute();
    sender.sent.length = 0;
    await sim.advance(180);
    expect(sender.sent.length).toBe(0);
    expect(sim.timerErrors).toEqual([]);
  });

  it("after the resend the safety desk sees the case sent, with the count", async () => {
    sender.sent.length = 0;
    const { id } = await sos(0);
    await sim.db.updateTable("sms_outbox").set({ status: "queued", provider: null, provider_ref: null, sent_at: null }).where("kind", "=", "sos_contact").where("status", "=", "sent").execute();
    const inc = await sim.db.selectFrom("incidents").select("contacts_sms").where("incident_id", "=", id).executeTakeFirstOrThrow();
    await sim.db.updateTable("incidents").set({ contacts_sms: JSON.stringify({ ...(inc.contacts_sms as object), status: "queued", sent: undefined }) }).where("incident_id", "=", id).execute();
    sender.sent.length = 0;
    // Before the minute: nothing yet (the command's own delivery may still be running).
    await sim.advance(30);
    expect(sender.sent.length).toBe(0);
    await sim.advance(60);
    expect(sender.sent.length).toBe(1);
    expect((await safety.get(`/admin/incidents/${id}`)).body["contactsSms"]).toMatchObject({ status: "sent", sent: 1, contacts: 1 });
  });
});
