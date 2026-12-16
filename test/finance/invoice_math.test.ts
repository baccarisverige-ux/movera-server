import { describe, expect, it } from "vitest";
import { splitRefund, vatSplit, vatStatusOn } from "../../src/finance/invoices.js";

/**
 * Contract v0.18.226 P1b step 2B (contract.json#sellerDetails.invoice.vat / creditNotes): the VAT of an amount that
 * includes VAT, rounded half away from zero to the minor unit, ex + vat = the amount exactly; the seller's VAT status on
 * a day from the status periods; a refund spread over the invoice lines without losing a minor unit.
 */
describe("v0.18.226 invoice VAT arithmetic", () => {
  it("splits an amount that includes VAT; ex + vat is the amount exactly", () => {
    expect(vatSplit(24500, 6)).toEqual({ exMinor: 23113, vatMinor: 1387 });
    expect(vatSplit(2750, 10)).toEqual({ exMinor: 2500, vatMinor: 250 });
    expect(vatSplit(1000, 0)).toEqual({ exMinor: 1000, vatMinor: 0 });
    expect(vatSplit(-100, 6)).toEqual({ exMinor: -94, vatMinor: -6 });
    expect(vatSplit(0, 25)).toEqual({ exMinor: 0, vatMinor: 0 });
    for (const rate of [5.5, 6, 10, 12, 20, 25]) {
      for (let amount = -500; amount <= 50000; amount += 37) {
        const { exMinor, vatMinor } = vatSplit(amount, rate);
        expect(exMinor + vatMinor).toBe(amount);
        // Half away from zero: never further than half a minor unit from the exact VAT.
        expect(Math.abs(vatMinor - (amount * rate) / (100 + rate))).toBeLessThanOrEqual(0.5);
      }
    }
  });

  it("the seller's VAT status on a day: the period with the latest from-date on or before it", () => {
    const periods = [
      { vatRegistered: false, vatRegisteredFrom: "2026-01-01", vatNumber: null },
      { vatRegistered: true, vatRegisteredFrom: "2026-06-01", vatNumber: "SE556036079301" },
    ];
    expect(vatStatusOn(periods, "2025-12-31")).toBeNull();
    expect(vatStatusOn(periods, "2026-05-31")).toEqual({ vatRegistered: false, vatNumber: null });
    expect(vatStatusOn(periods, "2026-06-01")).toEqual({ vatRegistered: true, vatNumber: "SE556036079301" });
    // A later entry with the same from-date wins (a correction the same day); unanswered entries never count.
    expect(vatStatusOn([...periods, { vatRegistered: false, vatRegisteredFrom: "2026-06-01", vatNumber: null }, { vatRegistered: null, vatRegisteredFrom: null, vatNumber: null }], "2026-07-01")).toEqual({ vatRegistered: false, vatNumber: null });
  });

  it("a change written later replaces everything from its date on (an admin's back-date wins over an older later-dated entry)", () => {
    const writes = [
      { vatRegistered: true, vatRegisteredFrom: "2026-01-01", vatNumber: "SE556036079301" },
      { vatRegistered: false, vatRegisteredFrom: "2026-12-16", vatNumber: null },
      { vatRegistered: true, vatRegisteredFrom: "2026-01-01", vatNumber: "SE556036079301" }, // admin: registered since 1 January after all
    ];
    expect(vatStatusOn(writes, "2026-12-20")).toEqual({ vatRegistered: true, vatNumber: "SE556036079301" });
    expect(vatStatusOn(writes.slice(0, 2), "2026-12-20")).toEqual({ vatRegistered: false, vatNumber: null });
    expect(vatStatusOn(writes.slice(0, 2), "2026-06-01")).toEqual({ vatRegistered: true, vatNumber: "SE556036079301" });
  });

  it("spreads a refund over the lines in proportion, to the minor unit", () => {
    expect(splitRefund([10000, 2000, 1000], 1300)).toEqual([1000, 200, 100]);
    const parts = splitRefund([9999, 1, 333], 777);
    expect(parts.reduce((a, b) => a + b, 0)).toBe(777);
    expect(splitRefund([5000], 5000)).toEqual([5000]);
  });
});
