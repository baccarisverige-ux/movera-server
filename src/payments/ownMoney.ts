import { sql } from "kysely";

/**
 * L-COMPANY-PAY release 1b (supervisor NO on #486, point 3): the company's money and the company's debt are never the
 * driver's own. His debt (drivers/owes.ts netByDriver, admin/driversOwing.ts NET_PER_DRIVER and recordPaidToMovera)
 * and the older rest taken from his payout (payments/connect.ts olderOwes) count only his own:
 * - an entry stamped for a company (payee_fleet_id, 0230) is the company's, except the driver's own share of a mixed
 *   pay-in-car ride (own_net_minor: the fee on the cash in his hand, his debt);
 * - a payout of a company (payee_fleet_id) is the company's: below 0 it is carried to the company's next payouts and
 *   settled with the company, never taken from his.
 * An entry or payout from before the stamp has no payee: his own, as before.
 */

/** One entry's part of the driver's own sum (the payout sum: every amount, less the cash of trips and cash tips). */
export const OWN_ENTRY_PART = (e: string) =>
  sql`CASE WHEN ${sql.ref(`${e}.payee_fleet_id`)} IS NULL THEN ${sql.ref(`${e}.amount_minor`)} - CASE WHEN ${sql.ref(`${e}.kind`)} IN ('trip', 'tip') THEN coalesce(${sql.ref(`${e}.cash_minor`)}, 0) ELSE 0 END
    ELSE coalesce(${sql.ref(`${e}.own_net_minor`)}, 0) END`;

/** A payout that is the driver's own (not a company's split payout). */
export const OWN_PAYOUT = (p: string) => sql<boolean>`${sql.ref(`${p}.payee_fleet_id`)} IS NULL`;
