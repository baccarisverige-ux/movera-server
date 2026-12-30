import type { Principal } from "../../auth/guard.js";
import { zonesOf } from "../../admin/lists.js";
import { contract } from "../../contract/contract.js";
import type { Executor } from "../../db/db.js";

/**
 * v0.18.306 (contract.json#ticketContext.parts): every part of the answer says what it is. present = there is
 * something; none = it was read and there is nothing; not_readable = failed, no_right or not_kept, never an empty list.
 */
export const TICKET_CONTEXT = (contract as unknown as { ticketContext?: { lowRatingMaxStars: number; reportsLimit: number } }).ticketContext ?? { lowRatingMaxStars: 3, reportsLimit: 50 };

export type Why = "failed" | "no_right" | "not_kept";
export type Part = { state: "present" | "none" | "not_readable"; why?: Why } & Record<string, unknown>;

export const NONE: Part = { state: "none" };
export const notReadable = (why: Why, more: Record<string, unknown> = {}): Part => ({ state: "not_readable", why, ...more });
export const present = (facts: Record<string, unknown>): Part => ({ state: "present", ...facts });
export const list = (items: readonly unknown[]): Part => (items.length ? present({ items }) : NONE);

/** What every reader gets: the plain database (no transaction, so one failed part leaves the others), the admin, whether he is shown the safety parts, the clock. */
export type ReadContext = { db: Executor; who: Principal; seesSafety: boolean; now: Date; failed: (part: string, error: unknown) => void };

/** One part: a read that fails is marked and logged, the others go on. */
export async function part(c: ReadContext, name: string, read: () => Promise<Part>): Promise<Part> {
  try {
    return await read();
  } catch (error) {
    c.failed(name, error);
    return notReadable("failed");
  }
}

/** All parts of one group, one after the other: opening a ticket holds few database connections. */
export async function parts(c: ReadContext, group: string, reads: Record<string, () => Promise<Part>>): Promise<Record<string, Part>> {
  const out: Record<string, Part> = {};
  for (const [name, read] of Object.entries(reads)) out[name] = await part(c, `${group}.${name}`, read);
  return out;
}

export const iso = (d: Date | null | undefined): string | undefined => d?.toISOString();
export const money = (amountMinor: number | string, currency: string) => ({ amountMinor: Number(amountMinor), currency });
/** Drops the fields that have no value, so the answer never carries null or undefined. */
export const known = (o: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null));

/** contract.json#ticketContext.erased: the first name, or the mark of an erased account and no name. */
export const named = (p: { first_name: string | null; erased_at: Date | null } | undefined): Record<string, unknown> =>
  p === undefined ? {} : p.erased_at ? { erased: true } : known({ firstName: p.first_name || undefined });

/** The admin's zones for a query; null = every zone. */
export const zonesFor = (who: Principal): string[] | null => zonesOf(who);
