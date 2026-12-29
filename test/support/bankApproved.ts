import { sql } from "kysely";

/**
 * Set-up for tests about something else than the approved bank: every driver's bank is approved, so the payout may leave
 * (src/drivers/bankApproved.ts). Use: vi.mock("../../src/drivers/bankApproved.js", () => import("../support/bankApproved.js")).
 * What happens without it: test/payments/bank_approved_gate.test.ts.
 */
export const bankStopSql = () => sql<boolean>`false`;
export const isBankStopped = async () => false;
export const isBankApproved = async () => true;
export const cardBankStopSql = () => sql<boolean>`false`;
