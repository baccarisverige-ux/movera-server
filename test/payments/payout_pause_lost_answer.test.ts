import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cardJobRun } from "../../src/jobs/cardSweep.js";
import { runningBankHold, setBankNoticeSenders } from "../../src/payments/bankChange.js";
import { runPayoutSchedules } from "../../src/payments/bankPayoutSchedule.js";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { stripeSignatureHeader } from "../../src/payments/stripe.js";
import { PLACES, Sim, type Admin, type Driver } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";
import { enrolForCodes } from "./superCode.js";

/**
 * Contract payoutHold.bankChange.stripePayouts, job TEN-PAYOUT-PAUSE-LOST-ANSWER: while a bank change pause runs the
 * driver's Stripe account is on manual payouts, also when the set-back of the pause before is not finished.
 */
const fake = cardFake();
const CONNECT = ["whsec", "made", "up", "pause"].join("_"); // made up, test only
let sim: Sim;
let driver: Driver;
let owner: Admin;
let ownerCode: () => string;
const db = () => sim.database.db;
const HOUR = 3_600_000;
const later = (ms: number) => new Date(sim.clock.now.getTime() + ms);
const acct = () => `acct_pl_${driver.id}`;
let n = 0;

const bank = (id: string, fingerprint: string, last4: string) => ({ id, object: "bank_account", fingerprint, last4, bank_name: "SEB", currency: "sek", default_for_currency: true, status: "new" });
async function connectEvent(type: string, object: Record<string, unknown>) {
  const raw = JSON.stringify({ id: `evt_pl_${++n}`, type, livemode: false, account: acct(), data: { object } });
  return (await sim.app.inject({ method: "POST", url: "/api/v1/webhooks/stripe-connect", headers: { "content-type": "application/json", "stripe-signature": stripeSignatureHeader(raw, CONNECT, sim.clock.now) }, payload: raw })).statusCode;
}
async function onboarded() {
  await db().insertInto("driver_payout_accounts").values({ driver_id: driver.id, account_id: acct(), status: "pending", created_at: sim.clock.now, updated_at: sim.clock.now }).onConflict((oc) => oc.column("driver_id").doUpdateSet({ status: "pending", account_id: acct() })).execute();
  expect(await connectEvent("account.external_account.created", bank("ba_old", "fp_old", "1111"))).toBe(200);
  await db().updateTable("driver_payout_accounts").set({ status: "active" }).where("driver_id", "=", driver.id).execute();
}
const changeBank = (fp = "fp_new", last4 = "2222") => connectEvent("account.external_account.created", bank(`ba_${fp}_${++n}`, fp, last4));
const scheduleCalls = () => fake.ops("payout_schedule").map((c) => (c["schedule"] as { interval: string }).interval);
const alerts = () => db().selectFrom("card_alerts").select(["alert_key", "solved_at"]).where((eb) => eb.or([eb("alert_key", "like", "payout_schedule:%"), eb("alert_key", "like", "transfer_refused:payout_%")])).execute();

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api, env: { STRIPE_CONNECT_WEBHOOK_SECRET: CONNECT } });
  await bankPayoutsOnEverywhere(sim.database.db);
  driver = await sim.driver(0, PLACES.nearSergels);
  owner = await sim.owner();
  ownerCode = await enrolForCodes(sim, owner);
});
afterAll(async () => {
  setCardStripe(null);
  setBankNoticeSenders({});
  await sim.stop();
});
beforeEach(async () => {
  fake.reset();
  fake.schedules.clear();
  setCardStripe(fake.api);
  setBankNoticeSenders({});
  for (const t of ["bank_change_notices", "driver_bank_holds", "driver_bank_accounts", "bank_change_settings", "card_job_failures", "card_alerts"] as const) await db().deleteFrom(t).execute();
  await db().deleteFrom("card_ops").where("kind", "=", "payout_schedule").execute();
  await db().deleteFrom("driver_payout_accounts").where("driver_id", "=", driver.id).execute();
  await db().updateTable("drivers").set({ payout_hold_at: null, payout_hold_reason: null, payout_hold_by: null }).where("driver_id", "=", driver.id).execute();
});

const WEEKLY = { interval: "weekly", delayDays: 4, weeklyAnchor: "monday" };
const MANUAL = { interval: "manual" };
const MINUTE = 60_000;
const START = new Date("2026-10-14T09:00:00Z");
const atStripe = () => fake.schedules.get(acct());
const go = (ms: number) => { sim.clock.now = later(ms); };
const job = (ms = 0) => { go(ms); return cardJobRun(db(), sim.clock.now); };
const reads = () => fake.ops("account_read").length;
const view = async () => {
  const res = await owner.get(`/admin/drivers/${driver.id}`);
  expect(res.status).toBe(200);
  return (res.body["stripePayouts"] as { state: string } | undefined)?.state ?? null;
};
const kinds = async () => (await alerts()).map((a) => [a.alert_key.split(":").slice(0, 2).join(":"), a.solved_at === null ? "open" : "solved"].join(" ")).sort();
type Loss = "lost" | "refused" | "outage" | "answered";
const lose = (how: Loss) => {
  if (how === "lost") fake.state.scheduleLostAnswers = 1;
  if (how === "refused") fake.state.scheduleRefusals = 1;
  if (how === "outage") fake.state.scheduleOutages = 1;
};
/** The first bank change, its pause ends after 72 h, the card job sets the schedule back (and its answer is lost, …). */
async function firstHoldEnds(how: Loss, original: typeof WEEKLY | { interval: string } | null = WEEKLY) {
  await onboarded();
  fake.schedules.set(acct(), original);
  expect(await changeBank("fp_a", "3333")).toBe(200);
  expect(atStripe()).toEqual(MANUAL);
  lose(how);
  await job(72 * HOUR + 1000);
}
async function newChange(fp = "fp_b") {
  expect(await changeBank(fp, "4444")).toBe(200);
  expect(await runningBankHold(db(), driver.id, sim.clock.now), "a new pause runs").toBeTruthy();
}

beforeEach(() => { sim.clock.now = new Date(START); });

describe("a new bank change while the set-back of the pause before is not finished", () => {
  for (const [name, how] of [["N1 its answer was lost", "lost"], ["N2 it was refused", "refused"], ["N3 it never reached the provider", "outage"]] as const) {
    it(`${name}: manual during the whole new pause, then once back to the original`, async () => {
      await firstHoldEnds(how);
      expect(atStripe()).toEqual(how === "lost" ? WEEKLY : MANUAL);
      go(20_000);
      await newChange();
      expect(atStripe(), "at once").toEqual(MANUAL);
      const sent = scheduleCalls().length;
      for (const t of [MINUTE, 59 * MINUTE, 70 * HOUR]) {
        await job(t);
        expect(atStripe()).toEqual(MANUAL);
        expect(await view()).toBe("manual");
      }
      expect(scheduleCalls().length, "nothing more is sent during the pause").toBe(sent);
      await job(HOUR + MINUTE);
      await job(MINUTE);
      expect(atStripe()).toEqual(WEEKLY);
      expect(scheduleCalls()).toEqual(["manual", "weekly", "manual", "weekly"]);
      expect(reads(), "the original is read once, before the first manual").toBe(1);
      expect(await view()).toBe(null);
      expect((await alerts()).filter((a) => a.solved_at === null)).toEqual([]);
    });
  }

  it("N4 three changes in a row, each while the set-back before it is unanswered: the very first schedule comes back", async () => {
    await firstHoldEnds("lost");
    for (const fp of ["fp_b", "fp_c"]) {
      go(20_000);
      await newChange(fp);
      expect(atStripe()).toEqual(MANUAL);
      await job(71 * HOUR);
      expect(atStripe()).toEqual(MANUAL);
      lose("lost");
      await job(HOUR + MINUTE);
      expect(atStripe()).toEqual(WEEKLY);
    }
    await job(5 * MINUTE);
    expect(atStripe()).toEqual(WEEKLY);
    expect(reads()).toBe(1);
    expect(await view()).toBe(null);
  });

  it("the back-off of the old set-back does not hold the new manual", async () => {
    await firstHoldEnds("outage");
    for (let i = 0; i < 4; i++) { lose("outage"); await job(HOUR); }
    expect(await kinds()).toContain("payout_schedule:payout_restore open");
    await newChange();
    expect(atStripe()).toEqual(MANUAL);
    expect(await kinds(), "the alert of the ended set-back is closed").not.toContain("payout_schedule:payout_restore open");
  });

  it("manual that cannot be confirmed in the new pause raises the alert that exists, and goes out later", async () => {
    await firstHoldEnds("lost");
    go(20_000);
    fake.state.scheduleOutages = 3;
    await newChange();
    expect(await view()).toBe("pausing");
    await job(2 * MINUTE);
    await job(5 * MINUTE);
    expect(await kinds()).toContain("payout_schedule:payout_pause open");
    expect(await view()).toBe("pausing");
    await job(10 * MINUTE);
    expect(atStripe()).toEqual(MANUAL);
    expect(await view()).toBe("manual");
  });
});

describe("the same moment", () => {
  it("N5 the set-back's own try and the new change together, 20 rounds: manual is always the last word", async () => {
    const orders: string[] = [];
    for (let round = 0; round < 20; round++) {
      await db().deleteFrom("bank_change_notices").execute();
      await db().deleteFrom("driver_bank_holds").execute();
      await db().deleteFrom("driver_bank_accounts").execute();
      await db().deleteFrom("card_ops").where("kind", "=", "payout_schedule").execute();
      await db().deleteFrom("card_job_failures").execute();
      fake.reset();
      await firstHoldEnds("lost");
      go(2 * MINUTE);
      fake.calls.length = 0;
      fake.state.probe = async (op) => { if (op === "payout_schedule") await new Promise((r) => setTimeout(r, (round * 7) % 30)); };
      const at = sim.clock.now;
      const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
      // The schedule part of the card job alone, so that it really meets the change: 10 rounds it starts first, 10 rounds second.
      await Promise.all([
        wait(Math.max(0, 10 - round) * 2).then(() => runPayoutSchedules(db(), at)),
        wait(Math.max(0, round - 10) * 2).then(() => changeBank(`fp_r${round}`, "5555")),
      ]);
      fake.state.probe = null;
      expect(await runningBankHold(db(), driver.id, sim.clock.now)).toBeTruthy();
      orders.push(scheduleCalls().join(">"));
      expect(atStripe(), `round ${round}: ${orders.at(-1)}`).toEqual(MANUAL);
      await job(MINUTE);
      expect(atStripe()).toEqual(MANUAL);
      expect(scheduleCalls().at(-1)).toBe("manual");
    }
    process.stdout.write(`N5 order of calls per round: ${orders.join(" | ")}\n`);
  });

  for (const [name, old] of [["a fresh run", 0], ["a run whose clock is 10 minutes old", 10 * MINUTE]] as const) {
    it(`N5 the change arrives while the set-back of ${name} is on its way: manual goes out after it, not before`, async () => {
      await onboarded();
      fake.schedules.set(acct(), WEEKLY);
      await changeBank("fp_a", "3333");
      go(72 * HOUR + 11 * MINUTE);
      const started = new Date(sim.clock.now.getTime() - old);
      const seen: string[] = [];
      let done = false;
      fake.state.probe = async (op) => {
        if (op !== "payout_schedule" || done) return;
        done = true;
        await newChange();
        seen.push(...scheduleCalls());
        expect(await view(), "the provider may be on weekly now").toBe("pausing");
      };
      await cardJobRun(db(), started);
      expect(seen, "nothing overtakes the set-back on its way").toEqual(["manual", "weekly"]);
      expect(scheduleCalls()).toEqual(["manual", "weekly", "manual"]);
      expect(atStripe()).toEqual(MANUAL);
      expect(await view()).toBe("manual");
    });
  }

  it("a server that stopped while it sent the set-back: manual waits for the end of its lease, then goes out", async () => {
    await firstHoldEnds("lost");
    go(20_000);
    await db().updateTable("card_ops").set({ lease_until: later(4 * MINUTE) }).where("op_key", "like", "payout_restore:%").execute();
    await newChange();
    expect(scheduleCalls()).toEqual(["manual", "weekly"]);
    expect(await view()).toBe("pausing");
    await job(5 * MINUTE);
    expect(atStripe()).toEqual(MANUAL);
    expect(await view()).toBe("manual");
  });
});

describe("the edges", () => {
  it("N6 released early before manual went out: ends on the original", async () => {
    await firstHoldEnds("lost");
    go(20_000);
    lose("outage");
    await newChange();
    const res = await owner.post(`/admin/drivers/${driver.id}/bank-hold/release`, { reason: "spoke to the driver", recoveryCode: ownerCode() });
    expect(res.status, JSON.stringify(res.body)).toBe(204);
    for (let i = 0; i < 4; i++) await job(2 * MINUTE);
    expect(atStripe()).toEqual(WEEKLY);
    expect(await view()).toBe(null);
  });

  for (const [name, original] of [["manual", MANUAL], ["unknown", null]] as const) {
    it(`N7 an original that was ${name} is left as it is, one alert`, async () => {
      await firstHoldEnds("answered", original);
      await newChange();
      await job(73 * HOUR);
      await job(MINUTE);
      expect(scheduleCalls().every((i) => i === "manual")).toBe(true);
      expect(atStripe()).toEqual(MANUAL);
      expect((await kinds()).every((k) => k === "payout_schedule:payout_restore open")).toBe(true);
    });
  }

  it("N8 what the admin page says at each step is true", async () => {
    await firstHoldEnds("lost");
    expect(await view()).toBe("restoring");
    go(20_000);
    fake.state.scheduleOutages = 1;
    await newChange();
    expect([await view(), atStripe()]).toEqual(["pausing", WEEKLY]);
    await job(2 * MINUTE);
    expect([await view(), atStripe()]).toEqual(["manual", MANUAL]);
    lose("outage");
    await job(73 * HOUR);
    expect([await view(), atStripe()]).toEqual(["restoring", MANUAL]);
    await job(2 * MINUTE);
    expect([await view(), atStripe()]).toEqual([null, WEEKLY]);
  });

  it("N10 one change and nothing lost: two calls, as before", async () => {
    await firstHoldEnds("answered");
    await job(5 * MINUTE);
    expect(scheduleCalls()).toEqual(["manual", "weekly"]);
    expect(reads()).toBe(1);
  });
});
