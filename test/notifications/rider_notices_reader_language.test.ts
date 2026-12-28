import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { payCardDebtWithCredit } from "../../src/payments/cardDebtWallet.js";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { PushDispatcher } from "../../src/push/dispatcher.js";
import type { PushMessage } from "../../src/push/fcm.js";
import { PLACES, Sim, type Admin, type Driver, type Rider } from "../e2e/harness.js";
import { cardFake } from "../payments/cardFake.js";
import { insertTrip } from "../support/seed.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

/**
 * Rider notices in every language (the driver ones: driver_notices_reader_language.test.ts): a notice written while the
 * rider used French reads in Swedish or English once they change their language. Each kind is written by the real flow.
 * The expected words are what the SAME flow writes when the language was that one from the start, so no text is repeated.
 */
const fake = cardFake();
const LANGS = ["sv", "en"] as const;
let sim: Sim;
let rider: Rider;
let owner: Admin;
let driver: Driver;
let seq = 0;
const SEK = (amountMinor: number) => ({ amountMinor, currency: "SEK" });
const db = () => sim.database.db;
const setLanguage = (language: string | null) => db().updateTable("riders").set({ language }).where("rider_id", "=", rider.id).execute();
const ended = () => new Date(sim.clock.now.getTime() - 3_600_000);

async function trip(values: Record<string, unknown> = {}): Promise<string> {
  const tripId = await insertTrip(db(), rider.id, { status: "completed" });
  await db().updateTable("trips").set({ zone_id: "Z001", ended_at: ended(), payment_method: "cash", payment_status: "captured", ...values } as never).where("trip_id", "=", tripId).execute();
  return tripId;
}
async function debt(): Promise<void> {
  const tripId = await trip({ payment_method: "card", card_state: "debt" });
  await db().insertInto("rider_card_debts").values({ debt_id: `cdb_l_${++seq}_${tripId}`, rider_id: rider.id, trip_id: tripId, currency: "SEK", amount_minor: 700, payment_method_id: `pm_card__${rider.id}`, retries: 0, next_retry_at: null, status: "open", created_at: new Date(sim.clock.now.getTime() - 86_400_000) } as never).execute();
}
const decline = (code: string) => Object.assign(fake.state, { declineCharge: true, chargeDeclineCode: code, chargeAdviceCode: null });
async function tried(code?: string) {
  await debt();
  if (code) decline(code);
  await cardSweep(db(), sim.clock.now);
}

/** Each kind: the real flow writes ONE notice of that kind to the rider. */
const KINDS: Record<string, () => Promise<unknown>> = {
  refund: async () => {
    const tripId = await trip();
    const version = (await db().selectFrom("trips").select("version").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).version;
    const sent = await owner.post(`/admin/trips/${tripId}/refund`, { expectedVersion: version, amount: SEK(500), reason: "Wrong route" });
    expect(sent.status, JSON.stringify(sent.body)).toBeLessThan(300);
  },
  receipt: async () => {
    const sent = await owner.post(`/admin/trips/${await trip()}/receipt/resend`, { reason: "Asked by phone" });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  },
  wallet_credit: async () => {
    const version = (await db().selectFrom("riders").select("version").where("rider_id", "=", rider.id).executeTakeFirstOrThrow()).version;
    const sent = await owner.post(`/admin/riders/${rider.id}/wallet-credit`, { expectedVersion: version, amount: SEK(500), reason: "goodwill" });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  },
  card_debt_paid: () => tried(),
  card_debt_try_failed: () => tried("insufficient_funds"),
  card_debt_try_stopped: () => tried("lost_card"),
  card_debt_try_needs_you: () => tried("authentication_required"),
  card_debt_paid_by_credit: async () => {
    await debt();
    await db().insertInto("rider_wallets").values({ rider_id: rider.id, currency: "SEK", balance_minor: 5000, updated_at: sim.clock.now } as never).execute();
    await payCardDebtWithCredit(db(), rider.id, "SEK", sim.clock.now);
  },
  card_confirm_needed: async () => {
    const quotes = await rider.quote({ categoryIds: ["economy"] });
    const booked = await rider.post("/trips", { quoteId: quotes.body["quotes"][0].quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: "card", paymentMethodId: `pm_card__${rider.id}` });
    expect(booked.status, JSON.stringify(booked.body)).toBe(201);
    await db().updateTable("trips").set({ driver_id: driver.id, hold_expires_at: new Date(sim.clock.now.getTime() + 3_600_000) }).where("trip_id", "=", booked.body["tripId"] as string).execute();
    Object.assign(fake.state, { declineHold: true, holdDeclineCode: "authentication_required" });
    await cardSweep(db(), sim.clock.now);
  },
};

async function clean() {
  fake.reset();
  setCardStripe(fake.api);
  await db().updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now }).where("ended_at", "is", null).execute();
  await db().updateTable("trips").set({ card_state: "released" }).where("card_state", "=", "held").execute();
  await db().updateTable("rider_card_debts").set({ status: "waived" }).where("status", "in", ["open", "next_payment", "disputed"]).execute();
  for (const table of ["card_job_failures", "card_attempt_failures", "card_attempt_blocks", "rider_wallets"] as const) await db().deleteFrom(table).execute();
  await db().deleteFrom("notifications").where("subject_id", "=", rider.id).execute();
}
/** The bell as the rider app reads it (GET /notifications). */
async function bell(kind: string) {
  const items = (await rider.get("/notifications")).body["items"] as Array<{ kind: string; title: string; body: string; data?: Record<string, unknown>; notificationId: string }>;
  const rows = items.filter((n) => n.kind === kind);
  expect(rows, `one ${kind}`).toHaveLength(1);
  return rows[0]!;
}
async function written(kind: string, language: string | null) {
  await clean();
  await setLanguage(language);
  await KINDS[kind]!();
}
const text = (n: { title: string; body: string }) => ({ title: n.title, body: n.body });

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  await bankPayoutsOnEverywhere(sim.database.db);
  rider = await sim.rider(0);
  owner = await sim.owner();
  driver = await sim.driver(0, PLACES.nearSergels);
  await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card"], cardPayments: { on: true, holdPercent: 20 }, cardDebtRetry: { enabled: true, triesPerDay: 1, maxTries: 8 } }));
  await db().updateTable("riders").set({ last_seen_zone_id: "Z001" }).where("rider_id", "=", rider.id).execute();
  await db().insertInto("rider_cards").values({ payment_method_id: `pm_card__${rider.id}`, rider_id: rider.id, brand: "visa", last4: "4242", created_at: sim.clock.now, removed_at: null, consent_at: sim.clock.now }).execute();
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(() => sim.advance(60));

describe("a rider notice reads in the rider's language of today", () => {
  for (const kind of Object.keys(KINDS)) {
    it(`${kind}: written in French, read in Swedish and English; French again stays French`, async () => {
      const own: Record<string, { title: string; body: string }> = {};
      for (const language of LANGS) {
        await written(kind, language);
        own[language] = text(await bell(kind));
      }
      await written(kind, "fr");
      const french = text(await bell(kind));
      for (const language of LANGS) {
        expect(own[language]!.body).not.toBe(french.body);
        await setLanguage(language);
        expect(text(await bell(kind)), language).toEqual(own[language]);
      }
      await setLanguage("fr");
      expect(text(await bell(kind))).toEqual(french);
    });

    it(`${kind}: no {place} left open in any language, and the app never gets the other languages`, async () => {
      await written(kind, "fr");
      const row = await db().selectFrom("notifications").select("data").where("subject_id", "=", rider.id).where("kind", "=", kind).executeTakeFirstOrThrow();
      const texts = (row.data as { texts?: { title: Record<string, string>; body: Record<string, string> } }).texts;
      expect(Object.keys(texts?.title ?? {}).sort()).toEqual(["en", "fr", "sv"]);
      expect(Object.keys(texts?.body ?? {}).sort()).toEqual(["en", "fr", "sv"]);
      expect(JSON.stringify(texts)).not.toMatch(/[{]\w+[}]/);
      expect((await bell(kind)).data ?? {}).not.toHaveProperty("texts");
    });
  }

  it("marking it read answers in the language of the list", async () => {
    await written("refund", "sv");
    const own = text(await bell("refund"));
    await written("refund", "fr");
    await setLanguage("sv");
    const read = await rider.post(`/notifications/${(await bell("refund")).notificationId}/read`, {});
    expect(read.body).toMatchObject({ read: true, ...own });
  });

  it("no language of the rider's own: the row stays in the trip country's language", async () => {
    await written("refund", "sv");
    const own = text(await bell("refund"));
    await written("refund", null);
    expect(text(await bell("refund"))).toEqual(own);
  });

  it("the push goes out in the rider's language and carries no texts", async () => {
    await written("refund", "fr");
    await db().insertInto("push_devices").values({ token: "tok_rider_language", actor: "rider", subject_id: rider.id, platform: "ios", provider: "fcm", updated_at: sim.clock.now } as never).execute();
    const sent: PushMessage[] = [];
    const dispatcher = new PushDispatcher(db(), { send: async (m: PushMessage) => (sent.push(m), "sent" as const) }, { clock: () => sim.clock.now });
    await db().updateTable("notifications").set({ pushed_at: null }).where("subject_id", "=", rider.id).execute();
    await dispatcher.sweep();
    const french = text(await bell("refund"));
    expect(sent.map((m) => ({ title: m.title, body: m.body }))).toEqual([french]);
    expect(JSON.stringify(sent[0]!.data)).not.toContain("texts");
  });
});
