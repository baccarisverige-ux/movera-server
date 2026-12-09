import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { carRuleProblems, defaultSettings, type CategoryRule } from "../../src/drivers/onboardingSettings.js";
import { catalogRuleProblems, computedRules, withComputedRules, type CatalogEntry } from "../../src/drivers/categoryRules.js";

/** Contract v0.18.206 (contract.json#categoryRulesAny): the fixture cases replayed through the server's pure rules. */
type Fixture = {
  country: string;
  catalog: Array<{ id: string; builtIn: boolean; seats: number; archivedAt?: string }>;
  computeOnRead: Array<{ name: string; stored: CategoryRule[]; expectPet?: CategoryRule; expectCustom: CategoryRule; expectSame?: boolean }>;
  validate: Array<{ category: string; ok: boolean; problem?: string }>;
  publishBaseYear: Array<{ rule: CategoryRule; problem: string | null }>;
  assign: Array<{ car: { year: number; seats: number; fuel: "petrol" | "electric" }; categoryIds: string[]; rows?: string; details: string[] }>;
  storedUnknown: { vehicle: { categoryIds: string[] }; ruleProblems: string[] };
  driverRead: { stored: CategoryRule[] };
};
const fx = JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/category_rules_any.json`, "utf8")) as Fixture;
const catalog: CatalogEntry[] = fx.catalog.map((c) => ({ id: c.id, builtIn: c.builtIn, seats: c.seats, archived: c.archivedAt !== undefined }));
const se = defaultSettings("SE");
const VAN: CategoryRule = { category: "airport_van", on: true, minYear: 2018, minSeats: 2, fuels: ["electric"] };

describe("categoryRulesAny.computeOnRead (fixture)", () => {
  for (const c of fx.computeOnRead) {
    it(c.name, () => {
      const rows = computedRules("SE", c.stored, catalog, true);
      if (c.expectPet) expect(rows.find((r) => r.category === "pet")).toEqual(c.expectPet);
      expect(rows.find((r) => r.category === "airport_van")).toEqual(c.expectCustom);
      if (c.expectSame) for (const s of c.stored) expect(rows.find((r) => r.category === s.category)).toEqual(s);
      // One row per ride category of the catalog not archived, in catalog order; no extra row is made up.
      expect(rows.map((r) => r.category)).toEqual(["economy", "comfort", "premium", "priority", "xl", "electric", "pet", "airport_van"]);
    });
  }

  it("a stored 7-rule document loads unchanged (the default SE document)", () => {
    const rows = computedRules("SE", se.vehicles.categories, catalog, false);
    expect(rows.slice(0, 7)).toEqual(se.vehicles.categories);
  });

  it("the driver read leaves out a stored row of an archived category; the admin read keeps it", () => {
    const stored = [...se.vehicles.categories, ...fx.driverRead.stored];
    expect(computedRules("SE", stored, catalog, true).some((r) => r.category === "old_custom")).toBe(true);
    expect(computedRules("SE", stored, catalog, false).some((r) => r.category === "old_custom")).toBe(false);
  });

  it("an Off custom row takes the base year of the built-in categories that are on (FR 2016), catalog seats clamped to 9", () => {
    const fr = defaultSettings("FR");
    const rows = computedRules("FR", fr.vehicles.categories, [...catalog, { id: "bus", builtIn: false, seats: 12, archived: false }], false);
    expect(rows.find((r) => r.category === "airport_van")).toMatchObject({ on: false, minYear: 2016, minSeats: 8 });
    expect(rows.find((r) => r.category === "bus")).toMatchObject({ on: false, minSeats: 9 });
  });
});

describe("categoryRulesAny.ruleIds and publishRules.baseYear (fixture)", () => {
  for (const v of fx.validate) {
    it(`a row for ${v.category} is ${v.ok ? "accepted" : "refused"}`, () => {
      const row: CategoryRule = { category: v.category, on: false, minYear: 2015, minSeats: 4, fuels: ["petrol"] };
      const problems = catalogRuleProblems({ ...se, vehicles: { ...se.vehicles, categories: [...se.vehicles.categories, row] } }, catalog);
      expect(problems).toEqual(v.ok ? [] : [v.problem]);
    });
  }
  for (const [i, c] of fx.publishBaseYear.entries()) {
    it(`base year case ${i + 1}: ${c.problem ?? "no problem"}`, () => {
      const problems = catalogRuleProblems({ ...se, vehicles: { ...se.vehicles, categories: [...se.vehicles.categories, c.rule] } }, catalog);
      expect(problems).toEqual(c.problem === null ? [] : [c.problem]);
    });
  }
  it("a built-in category below the base year is not refused by the custom guard (it IS the base year)", () => {
    const rows = se.vehicles.categories.map((r) => (r.category === "economy" ? { ...r, minYear: 2010 } : r));
    expect(catalogRuleProblems({ ...se, vehicles: { ...se.vehicles, categories: rows } }, catalog)).toEqual([]);
  });
});

describe("categoryRulesAny.unknownCategory (fixture assign cases)", () => {
  for (const [i, a] of fx.assign.entries()) {
    it(`assign case ${i + 1}: ${a.categoryIds.join(",")} -> ${a.details.join(",") || "fits"}`, () => {
      const stored = a.rows?.startsWith("airport_van On") ? [...se.vehicles.categories, VAN] : se.vehicles.categories;
      const settings = withComputedRules({ ...se, vehicles: { ...se.vehicles, categories: stored } }, catalog);
      expect(carRuleProblems(a.car, settings, a.categoryIds).filter((p) => !p.startsWith("economy:"))).toEqual(a.details);
    });
  }
  it("a stored unknown id shows as <id>:unknown_category in ruleProblems", () => {
    const settings = withComputedRules(se, catalog);
    expect(carRuleProblems({ year: 2020, seats: 4, fuel: "petrol" }, settings, fx.storedUnknown.vehicle.categoryIds)).toEqual(fx.storedUnknown.ruleProblems);
  });
});

describe("categoryRulesAny.audit zero price (fixture)", () => {
  it("zero = base, perKm, perMin and minimum all 0; a minimum alone is a price", async () => {
    const { zeroPrice } = await import("../../src/admin/categoryAudit.js");
    const z = (JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/category_rules_any.json`, "utf8")) as { zeroPrice: { zero: Record<string, unknown>; notZero: Record<string, unknown> } }).zeroPrice;
    expect(zeroPrice(z.zero)).toBe(true);
    expect(zeroPrice(z.notZero)).toBe(false);
    expect(zeroPrice({ ...z.zero, enabled: false })).toBe(false);
    // A missing field or a plain 0 counts as 0.
    expect(zeroPrice({ enabled: true, base: 0, perKm: { amountMinor: 0, currency: "SEK" } })).toBe(true);
  });

  it("the real fixture pricing document: no category is a zero price; with every amountMinor 0 it is", async () => {
    const { zeroPrice } = await import("../../src/admin/categoryAudit.js");
    const doc = JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/pricing_document.json`, "utf8")) as { categories: Record<string, Record<string, unknown>> };
    for (const c of Object.values(doc.categories)) expect(zeroPrice(c)).toBe(false);
    const economy = doc.categories["economy"]!;
    const zeroed = Object.fromEntries(Object.entries(economy).map(([k, v]) => [k, ["base", "perKm", "perMin", "minimum"].includes(k) ? { ...(v as object), amountMinor: 0 } : v]));
    expect(zeroPrice({ ...zeroed, enabled: true })).toBe(true);
  });
});
