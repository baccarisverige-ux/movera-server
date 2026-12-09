import { cashDue, type DiscountFareLine, type DriverCredit } from "../../../src/promotions/ports.js";

/** Fixture of the DriverCredit port (Lane B job 1 ledger stands in here until b2): one movera_credit per trip. */
export class FixtureCredit implements DriverCredit {
  readonly entries = new Map<string, { entryId: string; driverId: string; currency: string; line: DiscountFareLine }>();

  cashDueMinor(fareMinor: number, discount: DiscountFareLine | null): number {
    return cashDue(fareMinor, discount);
  }

  async creditDriver(input: { tripId: string; driverId: string; currency: string; line: DiscountFareLine }): Promise<{ entryId: string; amountMinor: number }> {
    const known = this.entries.get(input.tripId);
    if (known) return { entryId: known.entryId, amountMinor: known.line.amountMinor };
    const entryId = `ern_fixture_${this.entries.size + 1}`;
    this.entries.set(input.tripId, { entryId, driverId: input.driverId, currency: input.currency, line: input.line });
    return { entryId, amountMinor: input.line.amountMinor };
  }

  total(): number {
    return [...this.entries.values()].reduce((s, e) => s + e.line.amountMinor, 0);
  }
}
