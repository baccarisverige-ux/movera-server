import { afterAll, beforeAll, expect, it } from "vitest";
import { ALERT_AFTER_TRIES, noteFailure, noteSuccess } from "../../src/payments/cardOps.js";
import { Sim } from "../e2e/harness.js";

/**
 * Fable 1, 2026-12-22: the alert of a card step that keeps failing (e.g. Stripe gives no answer) stays open until the step
 * works and then closes by itself. Before, it stayed until an admin closed it, and never came back after that.
 */
let sim: Sim;
const HOUR = 3_600_000;
const REF = "trp_stuck";
const at = (h: number) => new Date(sim.clock.now.getTime() + h * HOUR);
const alert = async () => {
  const a = await sim.db.selectFrom("card_alerts").select(["solved_at", "solved_by"]).where("alert_key", "=", `card_job_stuck:${REF}`).execute();
  return a.map((x) => (x.solved_at === null ? "open" : `closed by ${String(x.solved_by)}`));
};
const fail = (h: number) => noteFailure(sim.db, REF, new Error("no answer"), at(h));
beforeAll(async () => {
  sim = await Sim.start({});
});
afterAll(async () => {
  await sim.stop();
});

it("opens at the 8th failure, stays, closes when the step works; it opens again when the step fails again", async () => {
  for (let i = 1; i < ALERT_AFTER_TRIES; i++) await fail(0);
  expect(await alert()).toEqual([]);
  await fail(1);
  await fail(7);
  expect(await alert()).toEqual(["open"]);
  await noteSuccess(sim.db, REF, at(8));
  expect(await alert()).toEqual(["closed by card_job"]);
  for (let i = 1; i <= ALERT_AFTER_TRIES; i++) await fail(9);
  expect(await alert()).toEqual(["open"]);
});

it("closed by an admin while it still fails: quiet for 24 hours, then open again", async () => {
  await sim.db.updateTable("card_alerts").set({ solved_at: at(10), solved_by: "adm_1" }).where("alert_key", "=", `card_job_stuck:${REF}`).execute();
  await fail(16);
  expect(await alert()).toEqual(["closed by adm_1"]);
  await fail(35);
  expect(await alert()).toEqual(["open"]);
});
