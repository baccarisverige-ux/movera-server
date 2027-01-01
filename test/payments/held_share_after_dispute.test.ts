import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { payoutDetails } from "../../src/admin/payoutDetails.js";
import { handleCardEvent } from "../../src/payments/cardEvents.js";
import { releaseHeldShares } from "../../src/payments/connect.js";
import { setCardStripe } from "../../src/payments/rideCard.js";
import type { StripeCardApi } from "../../src/payments/stripe.js";
import { PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";
import { cardFake } from "./cardFake.js";

/**
 * contract.json#cardPayments.disputes: a lost dispute keeps only the driver's share of that money from a held share, the
 * rest is sent. The release sends what is his at that moment, also when an earlier try of it failed; a first try that
 * reached Stripe after all is never sent a second time, and what the dispute kept is then a line on his next payout.
 */
const fake = cardFake();
/** What Stripe really has, by transfer group: the fake of the other tests never finds one. */
const atStripe: Array<{ id: string; group: string; amountMinor: number; key: string }> = [];
const stripe = { loseAnswers: 0, findOutages: 0, asked: 0 };
const card: StripeCardApi = {
  ...fake.card,
  async transfer(input) {
    const { id } = await fake.card.transfer(input);
    if (!atStripe.some((t) => t.key === input.idempotencyKey)) atStripe.push({ id, group: input.transferGroup ?? "", amountMinor: input.amountMinor, key: input.idempotencyKey });
    if (stripe.loseAnswers > 0) {
      stripe.loseAnswers--;
      throw new Error("the answer was lost");
    }
    return { id };
  },
  async findTransferByGroup(group) {
    stripe.asked++;
    if (stripe.findOutages > 0) {
      stripe.findOutages--;
      throw new Error("no answer");
    }
    const found = atStripe.find((t) => t.group === group);
    return found ? { id: found.id } : null;
  },
};
let sim: Sim;
let driver: Driver;
let rider: Rider;
let owner: Admin;
let n = 0;
const db = () => sim.database.db;
const MIN = 61_000;
/** One run of the release, `minutes` after the start of the test. */
const release = (minutes = 0) => releaseHeldShares(db(), card, new Date(sim.clock.now.getTime() + minutes * MIN));

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  await bankPayoutsOnEverywhere(db());
  driver = await sim.driver(0, PLACES.nearSergels);
  rider = await sim.rider(0);
  owner = await sim.owner();
  await db().insertInto("driver_payout_accounts").values({ driver_id: driver.id, account_id: `acct_${driver.id}`, status: "active", created_at: sim.clock.now, updated_at: sim.clock.now }).execute();
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  fake.reset();
  atStripe.length = 0;
  Object.assign(stripe, { loseAnswers: 0, findOutages: 0, asked: 0 });
  setCardStripe(fake.api);
  for (const t of ["card_job_failures", "card_alerts", "card_transfer_items"] as const) await db().deleteFrom(t).execute();
  await db().updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now }).where("ended_at", "is", null).execute();
  await db().updateTable("drivers").set({ payout_hold_at: null }).where("driver_id", "=", driver.id).execute();
});

type Held = { tripId: string; pi: string; payoutId: string; key: string };
/** A card ride (4000, his share 3000) held out of a paid payout and now due. */
async function heldShare(): Promise<Held> {
  const { tripId } = await rider.book();
  const pi = `pi_held_${++n}`;
  const payoutId = `po_held_${n}`;
  const from = new Date(Date.UTC(2026, 7, n));
  await db().updateTable("trips").set({ status: "completed", ended_at: sim.clock.now, driver_id: driver.id, payment_method: "card", payment_status: "captured", fare_minor: 4000, driver_earnings_minor: 3000, payment_intent_id: pi, card_state: "captured", card_captured_minor: 4000, card_available_on: null }).where("trip_id", "=", tripId).execute();
  await db().insertInto("payouts").values({ payout_id: payoutId, driver_id: driver.id, zone_id: "Z001", currency: "SEK", amount_minor: 3000, lines: JSON.stringify([]), trip_count: 1, source: "manual", status: "paid", period_start: from, period_end: new Date(from.getTime() + 86_400_000), created_at: sim.clock.now } as never).execute();
  await db().insertInto("card_transfer_items").values({ payout_id: payoutId, trip_id: tripId, driver_id: driver.id, currency: "SEK", amount_minor: 3000, held: true, hold_reason: "unsettled", created_at: sim.clock.now }).execute();
  return { tripId, pi, payoutId, key: `card_hold_release:${payoutId}:${tripId}` };
}
const event = (type: string, object: Json) => db().transaction().execute((trx) => handleCardEvent(trx, { type, data: { object } }, sim.clock.now));
const dispute = (h: Held, amount: number, name = "a") => ({ id: `dp_${h.pi}_${name}`, amount, currency: "sek", payment_intent: h.pi });
const opens = (h: Held, amount: number, name = "a") => event("charge.dispute.created", { ...dispute(h, amount, name), status: "needs_response" });
const closes = (h: Held, amount: number, status: "lost" | "won", name = "a") => event("charge.dispute.closed", { ...dispute(h, amount, name), status });
async function loses(h: Held, amount: number, name = "a") {
  await opens(h, amount, name);
  await closes(h, amount, "lost", name);
}
/** What the books say: the item, his next payout's lines, the dispute's record. */
async function books(h: Held) {
  const item = await db().selectFrom("card_transfer_items").select(["forfeited_minor", "outcome", "release_transfer_id"]).where("trip_id", "=", h.tripId).executeTakeFirstOrThrow();
  const lines = await db().selectFrom("earnings_entries").select(["entry_id", "amount_minor"]).where("trip_id", "=", h.tripId).where("kind", "=", "adjustment").orderBy("amount_minor").execute();
  const trip = await db().selectFrom("trips").select("driver_adjustments_minor").where("trip_id", "=", h.tripId).executeTakeFirstOrThrow();
  const rows = await db().selectFrom("card_dispute_adjustments").select(["held_kept_minor", "payout_line_minor", "entry_id"]).where("trip_id", "=", h.tripId).orderBy("dispute_id").execute();
  expect(rows.every((r) => Number(r.payout_line_minor) === 0 || lines.some((l) => l.entry_id === r.entry_id)), "a payout line names its entry").toBe(true);
  return { kept: Number(item.forfeited_minor), outcome: item.outcome, lines: lines.map((l) => Number(l.amount_minor)), onRide: Number(trip.driver_adjustments_minor ?? 0), disputes: rows.map((r) => [Number(r.held_kept_minor), Number(r.payout_line_minor)]) };
}
/** The bank payouts switch of the zone (contract.json#bankPayouts). */
const bankPayouts = (on: boolean) => sql`UPDATE config_live SET document = document || ${JSON.stringify({ bankPayouts: { on } })}::jsonb WHERE doc = 'driver_app_config' AND zone_id = 'Z001'`.execute(db());
const reached = (h: Held) => atStripe.filter((t) => t.group === h.key).map((t) => t.amountMinor);
const keptHalf = { kept: 1500, outcome: "released", lines: [], onRide: 0, disputes: [[1500, 0]] };

describe("a held share whose first release failed", () => {
  it("N1: a part dispute is lost before the next try: what is his now is sent, once", async () => {
    const h = await heldShare();
    fake.state.transferOutages = 1;
    expect(await release()).toBe(0);
    await loses(h, 2000);
    expect(await release(1)).toBe(1);
    expect(await release(2)).toBe(0);
    expect(reached(h)).toEqual([1500]);
    expect(await books(h)).toEqual(keptHalf);
  });

  it("N1: the same after a refusal of Stripe; its alert is closed", async () => {
    const h = await heldShare();
    fake.state.transferRefusals = 1;
    expect(await release()).toBe(0);
    await loses(h, 2000);
    expect(await release(1)).toBe(1);
    expect(reached(h)).toEqual([1500]);
    expect(await books(h)).toEqual(keptHalf);
    expect(await db().selectFrom("card_alerts").select("alert_key").where("alert_key", "like", "transfer_refused:%").where("solved_at", "is", null).execute()).toEqual([]);
  });

  it("N2, N3: dispute before the first try: 1500; a failed try without a dispute: 3000, once (controls)", async () => {
    const first = await heldShare();
    await loses(first, 2000);
    expect(await release()).toBe(1);
    expect([reached(first), await books(first)]).toEqual([[1500], keptHalf]);
    const second = await heldShare();
    fake.state.transferOutages = 1;
    expect(await release(1)).toBe(0);
    expect(await release(2)).toBe(1);
    expect(reached(second)).toEqual([3000]);
    expect(await books(second)).toEqual({ kept: 0, outcome: "released", lines: [], onRide: 0, disputes: [] });
  });

  it("N4: the first try reached Stripe, its answer was lost: nothing is sent again, the kept part is one line on his next payout", async () => {
    const h = await heldShare();
    stripe.loseAnswers = 1;
    expect(await release()).toBe(0);
    await loses(h, 2000);
    expect(await release(1)).toBe(1);
    expect(await release(2)).toBe(0);
    expect(reached(h)).toEqual([3000]);
    expect(await books(h)).toEqual({ kept: 0, outcome: "released", lines: [-1500], onRide: -1500, disputes: [[0, 1500]] });
  });

  it("N5: the whole share is lost after a failed try: nothing is sent, the share stays closed, Stripe is asked once", async () => {
    const h = await heldShare();
    fake.state.transferOutages = 1;
    expect(await release()).toBe(0);
    await loses(h, 4000);
    for (const at of [1, 2, 3]) expect(await release(at)).toBe(0);
    expect(reached(h)).toEqual([]);
    expect(await books(h)).toEqual({ kept: 3000, outcome: "forfeited", lines: [], onRide: 0, disputes: [[3000, 0]] });
    expect(stripe.asked).toBe(1);
  });

  it("N4 with N5: the whole share is lost, but the first try had reached Stripe: he owes all of it, once", async () => {
    const h = await heldShare();
    stripe.loseAnswers = 1;
    expect(await release()).toBe(0);
    await loses(h, 4000);
    await release(1);
    await release(2);
    expect(reached(h)).toEqual([3000]);
    expect(await books(h)).toEqual({ kept: 0, outcome: "released", lines: [-3000], onRide: -3000, disputes: [[0, 3000]] });
  });

  it("N6: two lost disputes around two failed tries: 1500 is left and sent once", async () => {
    const h = await heldShare();
    fake.state.transferOutages = 1;
    await release();
    await loses(h, 1333, "a");
    fake.state.transferOutages = 1;
    expect(await release(1)).toBe(0);
    await loses(h, 667, "b");
    expect(await release(5)).toBe(1);
    expect(reached(h)).toEqual([1500]);
    expect(await books(h)).toEqual({ kept: 1500, outcome: "released", lines: [], onRide: 0, disputes: [[1000, 0], [500, 0]] });
  });

  it("N6 with N4: the first try had reached Stripe: each dispute gets its own line, together what it kept", async () => {
    const h = await heldShare();
    stripe.loseAnswers = 1;
    await release();
    await loses(h, 1333, "a");
    await loses(h, 667, "b");
    expect(await release(1)).toBe(1);
    expect(reached(h)).toEqual([3000]);
    expect(await books(h)).toEqual({ kept: 0, outcome: "released", lines: [-1000, -500], onRide: -1500, disputes: [[0, 1000], [0, 500]] });
  });

  it("N7, N8: an open dispute keeps the share waiting; won: 3000, once", async () => {
    const h = await heldShare();
    fake.state.transferOutages = 1;
    await release();
    await opens(h, 2000);
    expect(await release(1)).toBe(0);
    expect(reached(h)).toEqual([]);
    await closes(h, 2000, "won");
    expect(await release(2)).toBe(1);
    expect(reached(h)).toEqual([3000]);
  });

  it("N9: two runs at the same moment: one transfer, one line", async () => {
    for (const lost of [false, true]) {
      const h = await heldShare();
      if (lost) stripe.loseAnswers = 1;
      else fake.state.transferOutages = 1;
      await release();
      await loses(h, 2000);
      await Promise.all([release(1), release(1), release(1)]);
      await release(10);
      expect(reached(h)).toEqual([lost ? 3000 : 1500]);
      expect(await books(h)).toEqual(lost ? { kept: 0, outcome: "released", lines: [-1500], onRide: -1500, disputes: [[0, 1500]] } : keptHalf);
    }
  });

  it("N10: a run that ends while it asks Stripe, and one that ends before the new send arrives: the next run sends once", async () => {
    const h = await heldShare();
    fake.state.transferOutages = 1;
    await release();
    await loses(h, 2000);
    stripe.findOutages = 1;
    expect(await release(1)).toBe(0);
    expect(reached(h)).toEqual([]);
    fake.state.transferOutages = 1;
    expect(await release(5)).toBe(0);
    expect(reached(h)).toEqual([]);
    expect(await release(20)).toBe(1);
    expect(reached(h)).toEqual([1500]);
    // The new amount went out under a key of its own, the same one at both tries.
    const keys = fake.ops("transfer").map((c) => [c["amountMinor"], c["idempotencyKey"]]);
    expect(keys).toEqual([[3000, h.key], [1500, `${h.key}:a1500`], [1500, `${h.key}:a1500`]]);
    expect(await books(h)).toEqual(keptHalf);
  });

  it("N10: the new send arrives but its answer is lost: the same key again, never a second transfer", async () => {
    const h = await heldShare();
    fake.state.transferOutages = 1;
    await release();
    await loses(h, 2000);
    stripe.loseAnswers = 1;
    expect(await release(1)).toBe(0);
    expect(await release(5)).toBe(1);
    expect(reached(h)).toEqual([1500]);
    expect(await books(h)).toEqual(keptHalf);
  });

  it("N11: paused, then the zone's switch off between the tries: it waits, then the right amount goes", async () => {
    const h = await heldShare();
    fake.state.transferOutages = 1;
    await release();
    await loses(h, 2000);
    await db().updateTable("drivers").set({ payout_hold_at: sim.clock.now }).where("driver_id", "=", driver.id).execute();
    expect(await release(1)).toBe(0);
    await db().updateTable("drivers").set({ payout_hold_at: null }).where("driver_id", "=", driver.id).execute();
    await bankPayouts(false);
    expect(await release(2)).toBe(0);
    expect(await release(3)).toBe(0);
    expect(reached(h)).toEqual([]);
    await bankPayouts(true);
    expect(await release(4)).toBe(1);
    expect(reached(h)).toEqual([1500]);
    expect(await books(h)).toEqual(keptHalf);
  });

  it("the dispute is lost while the send is under way: the record is made right when the answer is there", async () => {
    const h = await heldShare();
    const real = card.transfer;
    card.transfer = async (input) => {
      await loses(h, 2000);
      return real(input);
    };
    try {
      await release();
    } finally {
      card.transfer = real;
    }
    expect(reached(h)).toEqual([3000]);
    expect(await books(h)).toEqual({ kept: 0, outcome: "released", lines: [-1500], onRide: -1500, disputes: [[0, 1500]] });
  });

  it("no transaction is open while Stripe is asked", async () => {
    const h = await heldShare();
    fake.state.transferOutages = 1;
    await release();
    await loses(h, 2000);
    const real = card.findTransferByGroup;
    let locked = true;
    card.findTransferByGroup = async (group) => {
      await db().transaction().execute((trx) => trx.selectFrom("card_transfer_items").select("trip_id").where("trip_id", "=", h.tripId).forUpdate().noWait().execute());
      await db().transaction().execute((trx) => trx.selectFrom("drivers").select("driver_id").where("driver_id", "=", driver.id).forUpdate().noWait().execute());
      locked = false;
      return real(group);
    };
    try {
      expect(await release(1)).toBe(1);
    } finally {
      card.findTransferByGroup = real;
    }
    expect(locked).toBe(false);
  });
});

describe("two release runs that overlap, and what the payout shows", () => {
  /** Run B stops right after it read the stored plan, before it may send; `go` lets it go on. */
  function stopsAfterRead() {
    let reads = 0;
    let paused!: () => void, go!: () => void;
    const atPause = new Promise<void>((r) => (paused = r));
    const gate = new Promise<void>((r) => (go = r));
    const marked = new WeakSet<object>();
    const slow = db().withPlugin({
      transformQuery: ({ node, queryId }) => {
        const text = JSON.stringify(node);
        if (node.kind === "SelectQueryNode" && text.includes('"card_ops"') && text.includes('"created_at"')) marked.add(queryId);
        return node;
      },
      transformResult: async ({ result, queryId }) => {
        // The 1st read compares the amounts, the 2nd is the one of the send itself (cardOps.ts stripeOnce).
        if (marked.has(queryId) && ++reads === 2) {
          paused();
          await gate;
        }
        return result;
      },
    });
    return { slow, atPause, go };
  }

  it("F1: a run that read the plan before another run changed it sends the plan of now, under its own key", async () => {
    const h = await heldShare();
    fake.state.transferOutages = 1;
    await release();
    const { slow, atPause, go } = stopsAfterRead();
    const late = releaseHeldShares(slow as typeof sim.database.db, card, new Date(sim.clock.now.getTime() + MIN));
    await atPause;
    await loses(h, 2000);
    fake.state.transferOutages = 1;
    await release(2);
    go();
    await late;
    await release(20);
    expect(atStripe.filter((t) => t.group === h.key).map((t) => [t.amountMinor, t.key])).toEqual([[1500, `${h.key}:a1500`]]);
    expect(await books(h)).toEqual(keptHalf);
  });

  it("F1: a refusal counted by another run since the read: the next key, never the refused one again", async () => {
    const h = await heldShare();
    fake.state.transferOutages = 1;
    await release();
    const { slow, atPause, go } = stopsAfterRead();
    const late = releaseHeldShares(slow as typeof sim.database.db, card, new Date(sim.clock.now.getTime() + MIN));
    await atPause;
    fake.state.transferRefusals = 1;
    await release(2);
    go();
    await late;
    expect(atStripe.filter((t) => t.group === h.key).map((t) => [t.amountMinor, t.key])).toEqual([[3000, `${h.key}:r1`]]);
  });

  it("F1: a send that outlived its lease while the plan changed: what was really sent is recorded, the rest is one line", async () => {
    const h = await heldShare();
    let onItsWay!: () => void, arrive!: () => void;
    const started = new Promise<void>((r) => (onItsWay = r));
    const gate = new Promise<void>((r) => (arrive = r));
    const slowCard: StripeCardApi = { ...card, async transfer(input) { onItsWay(); await gate; return card.transfer(input); } };
    const slow = releaseHeldShares(db(), slowCard, sim.clock.now);
    await started;
    await loses(h, 2000);
    fake.state.transferOutages = 1;
    await release(6);
    arrive();
    await slow;
    await release(20);
    expect(reached(h)).toEqual([3000]);
    expect(await books(h)).toEqual({ kept: 0, outcome: "released", lines: [-1500], onRide: -1500, disputes: [[0, 1500]] });
  });

  for (const viewer of ["driver", "admin"] as const) {
    it(`F2: a dispute that had its own line already: the second line shows as the dispute too, never as rides (${viewer})`, async () => {
      const h = await heldShare();
      await db().updateTable("trips").set({ driver_earnings_minor: 3500 }).where("trip_id", "=", h.tripId).execute();
      stripe.loseAnswers = 1;
      await release();
      await loses(h, 4000);
      await release(1);
      await release(2);
      expect((await books(h)).lines).toEqual([-3000, -500]);
      await db().updateTable("earnings_entries").set({ payout_id: h.payoutId }).where("trip_id", "=", h.tripId).where("kind", "=", "adjustment").execute();
      const row = await db().selectFrom("payouts").selectAll().where("payout_id", "=", h.payoutId).executeTakeFirstOrThrow();
      const shown = (await payoutDetails(db(), [row as never], viewer, () => undefined)).get(h.payoutId)!;
      expect([shown.breakdown.rides.amountMinor, shown.breakdown.other?.amountMinor]).toEqual([0, -3500]);
      expect(shown.adjustments.map((a) => [a.type, a.tripId, a.amount.amountMinor]).sort()).toEqual([["dispute", h.tripId, -3000], ["dispute", h.tripId, -500]]);
      expect(new Set(shown.adjustments.map((a) => a.label)).size, "both lines carry the same text").toBe(1);
    });
  }
});

describe("N12: the books are the same whenever the dispute was lost", () => {
  async function figures(h: Held) {
    const row = await db().selectFrom("payouts").selectAll().where("payout_id", "=", h.payoutId).executeTakeFirstOrThrow();
    const details = (await payoutDetails(db(), [row as never], "driver", () => undefined)).get(h.payoutId)!;
    const page = (await owner.get("/admin/payments/card")).body;
    const share = (page["heldShares"] as Json[]).find((s) => s["payoutId"] === h.payoutId)!;
    const taken = (page["disputes"] as Json[]).find((d) => d["tripId"] === h.tripId)!;
    return {
      held: details.breakdown.held,
      other: details.breakdown.other,
      adjustments: details.adjustments.map((a) => [a.type, a.amount]),
      admin: { amount: share["amount"], kept: share["kept"], outcome: share["outcome"], taken: taken["driverShareTaken"] },
    };
  }
  it("before the first try and after a failed one", async () => {
    const before = await heldShare();
    await loses(before, 2000);
    await release();
    const after = await heldShare();
    fake.state.transferOutages = 1;
    await release(1);
    await loses(after, 2000);
    await release(2);
    expect(await figures(after)).toEqual(await figures(before));
    expect((await figures(after)).held).toEqual({ amount: { amountMinor: 1500, currency: "SEK" }, state: "sent" });
    expect([reached(before), reached(after)]).toEqual([[1500], [1500]]);
  });
});
