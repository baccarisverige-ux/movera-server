import { expect } from "vitest";
import { setLaterRideCards } from "../../src/payments/cardZone.js";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";

/** One rider, one driver and rides booked for later by card, Apple Pay or Google Pay, with the opening on. A Stripe stand-in. */
export const HOUR = 3_600_000;
export const FAR = { address: "Far away in the zone", lat: 59.22, lng: 18.15 };
export const METHODS = ["card", "apple_pay", "google_pay"] as const;
export type Method = (typeof METHODS)[number];
export const plus20 = (minor: number) => Math.ceil((minor * 120) / 100);
export type Booked = { id: string; at: number; atIso: string; pm: string; price: number };

export async function laterRideWorld() {
  const fake = cardFake();
  setLaterRideCards(true);
  const sim = await Sim.start({ stripe: fake.api });
  const rider: Rider = await sim.rider(0);
  const driver: Driver = await sim.driver(0, PLACES.nearSergels);
  // Each time a new sign-in: the tests move the clock by days.
  const methods = async (list: readonly string[], admin?: Admin) => sim.publish(admin ?? (await sim.admin("super")), "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: [...list], cardPayments: { on: true, holdPercent: 20 } }));
  await methods(["cash", ...METHODS], await sim.owner());
  expect((await rider.post("/rider/cards", { paymentMethodId: `pm_card__${rider.id}`, consent: true })).status).toBe(201);
  let n = 0;
  const w = {
    fake,
    sim,
    rider,
    driver,
    methods,
    /** Card: her saved one. Wallet: a new one-time pm_ of a sheet each time. */
    pmOf: (m: Method) => (m === "card" ? `pm_card__${rider.id}` : `pm_unattached_${m === "apple_pay" ? "apple" : "google"}_${++n}`),
    row: (id: string) => sim.db.selectFrom("trips").selectAll().where("trip_id", "=", id).executeTakeFirstOrThrow(),
    holds: async (id: string) => (await sim.db.selectFrom("trip_card_holds").select(["payment_intent_id", "amount_minor", "status"]).where("trip_id", "=", id).orderBy("created_at").execute()).map((x) => ({ id: x.payment_intent_id, amount: Number(x.amount_minor), status: x.status })),
    sweep: (at: Date | number = sim.clock.now) => cardSweep(sim.db, new Date(at)),
    async jumpTo(at: number) {
      sim.clock.now = new Date(at);
      await driver.heartbeat();
      await sim.tick();
    },
    async quote(more: Json = {}): Promise<Json> {
      return (await rider.quote({ categoryIds: ["economy"], ...more })).body["quotes"][0] as Json;
    },
    async book(m: Method | "cash", hours: number | null): Promise<Booked> {
      const at = new Date(sim.clock.now.getTime() + (hours ?? 0) * HOUR).toISOString();
      const when = hours === null ? { kind: "live" } : { kind: "scheduled", scheduledAt: at };
      const q = await w.quote(when);
      const pm = m === "cash" ? "" : w.pmOf(m);
      const res = await rider.post("/trips", { quoteId: q["quoteId"], categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], ...when, paymentMethod: m, ...(pm ? { paymentMethodId: pm } : {}) });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      fake.calls.length = 0;
      return { id: res.body["tripId"] as string, at: Date.parse(at), atIso: at, pm, price: Number(q["total"]["amountMinor"]) };
    },
    version: async (id: string) => (await rider.trip(id))["version"] as number,
    async patch(id: string, body: Json) {
      return rider.send("PATCH", `/trips/${id}`, { expectedVersion: await w.version(id), ...body });
    },
    async clean() {
      fake.reset();
      setCardStripe(fake.api);
      await sim.db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now, card_state: null }).where("ended_at", "is", null).execute();
      await sim.db.updateTable("trip_card_holds").set({ status: "released" }).where("status", "in", ["held", "to_release"]).execute();
      await sim.db.updateTable("drivers").set({ online_status: "online" }).execute();
      for (const t of ["card_job_failures", "card_attempt_failures", "card_attempt_blocks", "rider_fees", "rider_wallets"] as const) await sim.db.deleteFrom(t).execute();
    },
    async stop() {
      setLaterRideCards(false);
      setCardStripe(null);
      await sim.stop();
    },
  };
  return w;
}
export type LaterRideWorld = Awaited<ReturnType<typeof laterRideWorld>>;
