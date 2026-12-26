import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADMIN_ROLES, permissionsOf } from "../../src/admin/permissions.js";
import { Sim, type Admin, type Json, type Rider } from "../e2e/harness.js";

/**
 * Owner 2026-12-25 ("Yes, only the names"): every signed-in admin may read the id, the names and the country of the
 * zones they work in, whatever their role. The zone itself (outline, currency, open or closed) keeps zones.read.
 */

let sim: Sim;
let owner: Admin;
let rider: Rider;
let all: Json[];

beforeAll(async () => {
  sim = await Sim.start();
  owner = await sim.owner();
  rider = await sim.rider(0);
  all = (await owner.get("/admin/zones")).body["zones"] as Json[];
});
afterAll(async () => {
  await sim.stop();
});

const short = (zones: Json[]) => zones.map((z) => ({ zoneId: z["zoneId"], names: z["names"], country: z["country"] }));
const WITHOUT_ZONES = ["support", "safety", "finance", "content"] as const;

describe("GET /admin/zones/names", () => {
  it("the four roles are all the roles without zones.read", () => {
    expect(ADMIN_ROLES.filter((role) => !permissionsOf(role).includes("zones.read")).sort()).toEqual([...WITHOUT_ZONES].sort());
  });

  for (const role of WITHOUT_ZONES) {
    it(`${role}: the id, names and country of every zone they work in, open and closed, and no other field`, async () => {
      const res = await (await sim.admin(role)).get("/admin/zones/names");
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ zones: short(all) });
      expect(all.some((z) => z["open"] === false)).toBe(true);
    });

    it(`${role} of one zone: only that zone`, async () => {
      const res = await (await sim.admin(role, ["Z002"])).get("/admin/zones/names");
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ zones: short(all.filter((z) => z["zoneId"] === "Z002")) });
    });

    it(`${role}: the zones themselves and a zone's areas stay refused`, async () => {
      const admin = await sim.admin(role);
      for (const path of ["/admin/zones", "/admin/zones/BMA/queue-area", "/admin/areas"]) {
        const res = await admin.get(path);
        expect([path, res.status, res.body["reason"]]).toEqual([path, 403, "missing_permission"]);
      }
      expect((await admin.put("/admin/zones/Z001", { expectedVersion: 1, names: { sv: "A", fr: "A", en: "A" } })).status).toBe(403);
    });
  }

  it("support, safety and finance: settings and prices stay refused", async () => {
    for (const role of ["support", "safety", "finance"] as const) {
      const res = await (await sim.admin(role)).get("/admin/config/pricing?zoneId=Z001");
      expect([role, res.status, res.body["reason"]]).toEqual([role, 403, "missing_permission"]);
    }
  });

  it("an admin of one country: that country's zones only", async () => {
    const admin = await sim.admin("support");
    await sim.db.updateTable("admins").set({ countries: ["FR"] }).where("admin_id", "=", admin.id).execute();
    const zones = (await admin.get("/admin/zones/names")).body["zones"] as Json[];
    expect(zones).toEqual(short(all.filter((z) => z["country"] === "FR")));
    expect(zones.length).toBeGreaterThan(0);
  });

  it("no token: 401; a rider: 403", async () => {
    expect((await sim.request("GET", "/admin/zones/names", undefined)).status).toBe(401);
    expect((await rider.get("/admin/zones/names")).status).toBe(403);
  });
});
