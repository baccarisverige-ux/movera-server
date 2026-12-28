import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { base32Decode, totpCode, totpStep } from "../../src/admin/totp.js";
import { PLACES, Sim, type Admin, type Driver } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";
import { setCardStripe } from "../../src/payments/rideCard.js";

/**
 * R10 (contract.json#payoutHold.bankChange.whoMayShorten, v0.18.301): the payout pause after a bank change is made
 * shorter, or ended early for one driver, only by a Super admin with a fresh second factor and a reason; one audit row.
 * The same reason names as the bank payouts switch (v0.18.272). Longer or equal stays as it was.
 */
const fake = cardFake();
let sim: Sim;
let driver: Driver;
let owner: Admin;
let secret: string;
let ownerEmail: string;
let recoveryCodes: string[];
/** The audit is append-only: each test reads only the rows written after it started. */
let auditFrom = "0";
let bare: Admin;
let finance: Admin;
let config: Admin;
const db = () => sim.database.db;
const HOLD = "/admin/payments/bank-change-hold";
const code = () => {
  // A code is good once: the next 30-second step for every use.
  sim.clock.now = new Date(sim.clock.now.getTime() + 30_000);
  return totpCode(base32Decode(secret), totpStep(sim.clock.now));
};
const wrongCode = () => (code() === "000000" ? "111111" : "000000");
const hours = async () => (await owner.get(HOLD)).body["hours"] as number;
const setHours = (value: number) => db().insertInto("bank_change_settings").values({ id: 1, hours: value, updated_at: sim.clock.now, updated_by: null }).onConflict((oc) => oc.column("id").doUpdateSet({ hours: value })).execute();
const audits = (action: string) => db().selectFrom("admin_audit").select(["admin_id", "detail"]).where("action", "=", action).where("audit_id", ">", auditFrom).orderBy("audit_id").execute();
const failures = async () => (await db().selectFrom("admin_sign_in_failures").select("email").where("email", "=", ownerEmail).execute()).length;
const answer = (r: { status: number; body: Record<string, unknown> }) => [r.status, r.body["reason"]];
const release = (who: Admin, body: object) => who.post(`/admin/drivers/${driver.id}/bank-hold/release`, body);
const running = async () => (await db().selectFrom("driver_bank_holds").select("released_at").where("driver_id", "=", driver.id).executeTakeFirstOrThrow()).released_at === null;

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  driver = await sim.driver(0, PLACES.nearSergels);
  owner = await sim.owner();
  ownerEmail = (await db().selectFrom("admins").select("email").where("admin_id", "=", owner.id).executeTakeFirstOrThrow()).email;
  const start = await owner.post("/admin/auth/totp/enrol", { password: "a long e2e test password" });
  expect(start.status, JSON.stringify(start.body)).toBe(200);
  secret = start.body["secret"] as string;
  const confirmed = await owner.post("/admin/auth/totp/enrol/confirm", { code: totpCode(base32Decode(secret), totpStep(sim.clock.now)) });
  expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
  recoveryCodes = confirmed.body["recoveryCodes"] as string[];
  bare = await sim.admin("super");
  finance = await sim.admin("finance");
  config = await sim.admin("config");
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  await db().deleteFrom("admin_sign_in_failures").execute();
  auditFrom = String((await db().selectFrom("admin_audit").select((eb) => eb.fn.max("audit_id").as("n")).executeTakeFirstOrThrow()).n ?? 0);
  await db().deleteFrom("driver_bank_holds").execute();
  await setHours(72);
});

describe("PUT /admin/payments/bank-change-hold: shorter", () => {
  it("another admin with settings.publish: 403 super_admin_only, 0 included, nothing saved", async () => {
    for (const h of [71, 0]) expect(answer(await config.put(HOLD, { hours: h, reason: "shorter please", totpCode: "123456" }))).toEqual([403, "super_admin_only"]);
    expect(await hours()).toBe(72);
    expect(await audits("payout.bank_hold_setting")).toEqual([]);
  });
  it("never saved: shorter than the default is shorter", async () => {
    await db().deleteFrom("bank_change_settings").execute();
    expect(answer(await config.put(HOLD, { hours: 24, reason: "shorter please" }))).toEqual([403, "super_admin_only"]);
    expect(await hours()).toBe(72);
  });
  it("a Super admin without a code (as an older admin page sends it) or with a wrong one: 403 invalid_totp_code, counted", async () => {
    expect(answer(await owner.put(HOLD, { hours: 0, reason: "older page" }))).toEqual([403, "invalid_totp_code"]);
    expect(answer(await owner.put(HOLD, { hours: 0, reason: "wrong code", totpCode: wrongCode() }))).toEqual([403, "invalid_totp_code"]);
    expect(await failures()).toBe(2);
    expect(await hours()).toBe(72);
    expect(await audits("payout.bank_hold_setting")).toEqual([]);
  });
  it("a Super admin without two-step sign-in: 403 totp_not_enrolled", async () => {
    expect(answer(await bare.put(HOLD, { hours: 0, reason: "no two-step", totpCode: "123456" }))).toEqual([403, "totp_not_enrolled"]);
    expect(await hours()).toBe(72);
  });
  it("after 5 wrong codes: 429 sign_in_locked, also with the right code", async () => {
    for (let k = 0; k < 5; k++) await owner.put(HOLD, { hours: 0, reason: "wrong code", totpCode: wrongCode() });
    expect(answer(await owner.put(HOLD, { hours: 0, reason: "right code", totpCode: code() }))).toEqual([429, "sign_in_locked"]);
    expect(await hours()).toBe(72);
  });
  it("a Super admin with a fresh code or a recovery code saves; the reason is needed; one audit row each, without the code", async () => {
    for (const reason of [undefined, "ab", "x".repeat(301)]) expect(answer(await owner.put(HOLD, { hours: 24, reason, totpCode: code() }))).toEqual([400, "reason_required"]);
    const sent = code();
    const ok = await owner.put(HOLD, { hours: 24, reason: "shorter now", totpCode: sent });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body).toMatchObject({ hours: 24, updatedBy: owner.id });
    // The same code again is not fresh.
    expect(answer(await owner.put(HOLD, { hours: 12, reason: "same code", totpCode: sent }))).toEqual([403, "invalid_totp_code"]);
    expect((await owner.put(HOLD, { hours: 0, reason: "off for now", recoveryCode: recoveryCodes[0] })).status).toBe(200);
    expect(await audits("payout.bank_hold_setting")).toEqual([
      { admin_id: owner.id, detail: { before: { hours: 72 }, after: { hours: 24 }, reason: "shorter now" } },
      { admin_id: owner.id, detail: { before: { hours: 24 }, after: { hours: 0 }, reason: "off for now" } },
    ]);
  });
  it("the same hours or longer: every admin with settings.publish, without a code, as before", async () => {
    expect((await config.put(HOLD, { hours: 72, reason: "no change" })).status).toBe(200);
    expect((await config.put(HOLD, { hours: 100, reason: "longer" })).status).toBe(200);
    expect((await owner.put(HOLD, { hours: 120, reason: "longer still" })).status).toBe(200);
    expect(answer(await config.put(HOLD, { hours: 119, reason: "one hour less" }))).toEqual([403, "super_admin_only"]);
    expect(await hours()).toBe(120);
    expect((await finance.put(HOLD, { hours: 168, reason: "longer" })).status).toBe(403);
  });
  it("a longer pause saved at the same moment is not shortened by an admin who saw the old hours", async () => {
    // The writer below holds the setting with 168 hours; the other admin's 100 (longer than the old 72) must wait, then be refused.
    let sent: Promise<{ status: number; body: Record<string, unknown> }> | undefined;
    await db().transaction().execute(async (trx) => {
      await trx.updateTable("bank_change_settings").set({ hours: 168 }).where("id", "=", 1).execute();
      sent = config.put(HOLD, { hours: 100, reason: "longer, I think" });
      await new Promise((done) => setTimeout(done, 400));
    });
    expect(answer(await sent!)).toEqual([403, "super_admin_only"]);
    expect(await hours()).toBe(168);
  });
});

describe("POST /admin/drivers/{driverId}/bank-hold/release: ending one driver's pause early", () => {
  beforeEach(async () => {
    await db().insertInto("driver_bank_holds").values({ driver_id: driver.id, since: sim.clock.now, until: new Date(sim.clock.now.getTime() + 72 * 3_600_000), event_id: `evt_${sim.clock.now.getTime()}`, currency: "SEK", old_last4: "1111", new_last4: "2222" } as never).execute();
  });
  it("another admin with finance.edit: 403 super_admin_only; without the permission as before; the pause runs on", async () => {
    expect(answer(await release(finance, { reason: "driver called", totpCode: "123456" }))).toEqual([403, "super_admin_only"]);
    expect((await release(config, { reason: "driver called" })).body["reason"]).not.toBe("super_admin_only");
    expect(await running()).toBe(true);
    expect(await audits("payout.bank_hold_release")).toEqual([]);
  });
  it("a Super admin: no code or a wrong one, not enrolled, locked: refused, the pause runs on", async () => {
    expect(answer(await release(owner, { reason: "older page" }))).toEqual([403, "invalid_totp_code"]);
    expect(answer(await release(owner, { reason: "wrong code", totpCode: wrongCode() }))).toEqual([403, "invalid_totp_code"]);
    expect(await failures()).toBe(2);
    expect(answer(await release(bare, { reason: "no two-step", totpCode: "123456" }))).toEqual([403, "totp_not_enrolled"]);
    for (let k = 0; k < 3; k++) await release(owner, { reason: "wrong code", totpCode: wrongCode() });
    expect(answer(await release(owner, { reason: "right code", totpCode: code() }))).toEqual([429, "sign_in_locked"]);
    expect(await running()).toBe(true);
    expect(await audits("payout.bank_hold_release")).toEqual([]);
  });
  it("a driver without a zone is a Super admin's of all zones; the admin's own zone and another zone as before", async () => {
    const { zone_ids: home } = await db().selectFrom("drivers").select("zone_ids").where("driver_id", "=", driver.id).executeTakeFirstOrThrow();
    const driverIn = (zone_ids: string[]) => db().updateTable("drivers").set({ zone_ids }).where("driver_id", "=", driver.id).execute();
    const zoned = await sim.admin("super", home);
    const key = (await zoned.post("/admin/auth/totp/enrol", { password: "a long e2e test password" })).body["secret"] as string;
    const fresh = () => {
      sim.clock.now = new Date(sim.clock.now.getTime() + 30_000);
      return totpCode(base32Decode(key), totpStep(sim.clock.now));
    };
    expect((await zoned.post("/admin/auth/totp/enrol/confirm", { code: fresh() })).status).toBe(200);
    try {
      for (const zones of [[], ["Z_OTHER"]]) {
        await driverIn(zones);
        expect(answer(await release(zoned, { reason: "driver called", totpCode: fresh() })), JSON.stringify(zones)).toEqual([403, "zone_out_of_scope"]);
        expect(await running()).toBe(true);
      }
      expect(await audits("payout.bank_hold_release")).toEqual([]);
      await driverIn(home);
      expect((await release(zoned, { reason: "driver called", totpCode: fresh() })).status).toBe(204);
      await db().updateTable("driver_bank_holds").set({ released_at: null, released_by: null, release_reason: null }).where("driver_id", "=", driver.id).execute();
      await driverIn([]);
      expect((await release(owner, { reason: "driver called", totpCode: code() })).status).toBe(204);
    } finally {
      await driverIn(home);
    }
  });
  it("a Super admin with a reason and a fresh code (or a recovery code) ends it; one audit row; again: 409", async () => {
    expect(answer(await release(owner, { totpCode: code() }))).toEqual([400, "reason_required"]);
    const ok = await release(owner, { reason: "driver called, own bank", totpCode: code() });
    expect(ok.status, JSON.stringify(ok.body)).toBe(204);
    expect(await running()).toBe(false);
    expect(await audits("payout.bank_hold_release")).toMatchObject([{ admin_id: owner.id, detail: { reason: "driver called, own bank" } }]);
    expect(JSON.stringify(await audits("payout.bank_hold_release"))).not.toContain("totp");
    expect(answer(await release(owner, { reason: "once more", recoveryCode: recoveryCodes[1] }))).toEqual([409, "bank_hold_not_found"]);
  });
});
