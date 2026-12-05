import { contract } from "../contract/contract.js";

/**
 * v0.18.205 (contract.json#guestBooking.nameRules): the guest name of POST /trips. NFC; typographic apostrophes become a
 * plain '; spaces trimmed and collapsed; then 2-40 characters of letters of any script, combining marks, spaces, hyphens
 * and apostrophes, at least 2 letters. Anything else is refused (400 invalid_guest_name), never changed into something
 * else. null / absent = no guest. Used only by POST /trips.
 */
type Rules = { minLength: number; maxLength: number; minLetters: number; apostrophes: string[] };
const RULES = (contract as unknown as { guestBooking: { nameRules: Rules } }).guestBooking.nameRules;
const ALLOWED = /^[\p{L}\p{M} '-]+$/u;
const LETTER = /\p{L}/gu;

export function normaliseGuestName(input: unknown): { ok: true; value: string | null } | { ok: false } {
  if (input === undefined || input === null) return { ok: true, value: null };
  if (typeof input !== "string") return { ok: false };
  let v = input.normalize("NFC");
  for (const a of RULES.apostrophes) v = v.split(a).join("'");
  if (/[\r\n\t\v\f\u2028\u2029]/.test(v)) return { ok: false };
  v = v.replace(/^ +| +$/g, "").replace(/ {2,}/g, " ");
  const length = [...v].length;
  if (length < RULES.minLength || length > RULES.maxLength) return { ok: false };
  if (!ALLOWED.test(v)) return { ok: false };
  if ((v.match(LETTER) ?? []).length < RULES.minLetters) return { ok: false };
  return { ok: true, value: v };
}
