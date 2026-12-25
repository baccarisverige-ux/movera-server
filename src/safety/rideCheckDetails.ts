import type { Selectable } from "kysely";
import type { RideChecksTable } from "../db/schema.js";
import { SAFETY } from "./incidents.js";

/**
 * What the person answered on the ride check card (contract v0.18.285, contract.json#safety.rideCheck.details): the row
 * tapped (reasonCode), the follow-up answers and the person's own words (note).
 *
 * Nothing here ever refuses a report: I need help must arrive whatever stands in its details. A part outside the limits
 * is cut (note) or left out (reasonCode, one answer). The note is private: never log it.
 */

type Rules = { silentCaseReasons?: string[]; silentCaseNeedsNote?: string[]; details?: { limits?: Partial<Limits> } };
type Limits = { answers: number; note: number };
const RULES = (SAFETY as unknown as { rideCheck: Rules }).rideCheck;
/** The contract's lists and limits; the defaults are the same values, for a contract copy older than 0.18.285. */
export const SILENT_CASE_REASONS: readonly string[] = RULES.silentCaseReasons ?? ["wrong_place", "asked_to_leave", "car_broke_down", "something_else"];
/** Of these, the reasons that open a case only when the person wrote a note. */
const NEEDS_NOTE: readonly string[] = RULES.silentCaseNeedsNote ?? ["something_else"];
const LIMITS: Limits = { answers: 6, note: 280, ...RULES.details?.limits };
/** Lower-case snake, at most 40 characters (details.limits.reasonCode and .id). */
const CODE = /^[a-z0-9_]{1,40}$/;

type CheckRow = Selectable<RideChecksTable>;
export type RideCheckAnswer = { questionId: string; optionId: string };
export type RideCheckDetails = { reasonCode?: string; answers?: RideCheckAnswer[]; note?: string };
type Stored = Pick<CheckRow, "reason_code" | "details" | "note">;

const code = (v: unknown): string | undefined => {
  const text = typeof v === "string" ? v.trim().toLowerCase() : "";
  return CODE.test(text) ? text : undefined;
};

function answersOf(v: unknown): RideCheckAnswer[] {
  if (!Array.isArray(v)) return [];
  const out: RideCheckAnswer[] = [];
  for (const item of v as unknown[]) {
    const { questionId, optionId } = (item ?? {}) as Record<string, unknown>;
    const q = code(questionId);
    const o = code(optionId);
    if (q && o && out.length < LIMITS.answers) out.push({ questionId: q, optionId: o });
  }
  return out;
}

/** The person's words as they can be stored: no control characters or half emoji (the database refuses them), cut whole. */
function noteOf(v: unknown): string {
  if (typeof v !== "string") return "";
  const text = v.replace(/[^\P{Cc}\n]/gu, " ").replace(/\p{Cs}/gu, "\u{FFFD}").trim();
  return [...text].slice(0, LIMITS.note).join("").trim();
}

/** The body's `details`, or undefined when nothing in it can be used. */
export function readDetails(v: unknown): RideCheckDetails | undefined {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined;
  const body = v as Record<string, unknown>;
  const reasonCode = code(body["reasonCode"]);
  const answers = answersOf(body["answers"]);
  const note = noteOf(body["note"]);
  if (!reasonCode && !answers.length && !note) return undefined;
  return { ...(reasonCode ? { reasonCode } : {}), ...(answers.length ? { answers } : {}), ...(note ? { note } : {}) };
}

/** The columns of a new or changed check for `details`. */
export function detailColumns(details: RideCheckDetails): { reason_code: string | null; details: string | null; note: string | null } {
  return { reason_code: details.reasonCode ?? null, details: details.answers ? JSON.stringify(details.answers) : null, note: details.note ?? null };
}

/** reasonCode?, answers?, note? of a stored check, as Incident.rideCheck and the admin's rows carry them. */
export function detailFields(row: Stored): RideCheckDetails {
  const answers = answersOf(row.details);
  return { ...(row.reason_code ? { reasonCode: row.reason_code } : {}), ...(answers.length ? { answers } : {}), ...(row.note ? { note: row.note } : {}) };
}

/**
 * The same checkId again: the newest non-empty details win. With the same reason a part missing in the later send keeps
 * what was stored; another reason replaces all. Null = nothing changes.
 */
export function mergeDetails(row: Stored, sent: RideCheckDetails | undefined): RideCheckDetails | null {
  if (!sent) return null;
  const had = detailFields(row);
  const sameReason = !sent.reasonCode || !had.reasonCode || sent.reasonCode === had.reasonCode;
  const next = sameReason ? { ...had, ...sent } : sent;
  const flat = (d: RideCheckDetails) => JSON.stringify([d.reasonCode, d.answers, d.note]);
  return flat(next) === flat(had) ? null : next;
}

/** An answer that is not I need help, with a reason that opens a silent case (owner Q3, 2026-12-11). */
export const isSilentReport = (answer: string | null | undefined, { reasonCode, note }: RideCheckDetails): boolean =>
  answer === "ok" && reasonCode !== undefined && SILENT_CASE_REASONS.includes(reasonCode) && (!!note || !NEEDS_NOTE.includes(reasonCode));
