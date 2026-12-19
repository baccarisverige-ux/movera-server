/** v0.18.226 (contract.json#sellerDetails.vatFrom / invoice.snapshot): calendar days as YYYY-MM-DD. */

/** A `date` column as YYYY-MM-DD (node-postgres reads it as local midnight, so the local getters give the day back). */
export function isoDay(d: Date | string | null | undefined): string | null {
  if (d === null || d === undefined) return null;
  if (typeof d === "string") return d.slice(0, 10);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** The day of `now` in a time zone, YYYY-MM-DD. */
export const dayIn = (now: Date, timeZone: string): string => new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
