import { contract } from "../contract/contract.js";

/**
 * Contract v0.18.257 (contract.json#topRatedRow; RULE0 point 22, job J22, owner decision 180; no rating rule, decision
 * 152 stays): RiderAppConfig.topRatedRow { on }, the zone's switch for the rider app's top-rated drivers row. Stored in
 * the zone's rider document as the admin publishes it (a non-boolean on is refused on save); served always, with the
 * default below when the document has none (a document published before v0.18.257).
 */

/**
 * THE served default when a zone's rider document has no topRatedRow. OPEN QUESTION Q113 (session A, 2026-12-24): the
 * contract says configDefaults.topRatedRowOn (true), the leading session's order says "off everywhere". This one
 * constant is the only place to change; the tests cover both values. Until Q113 is answered it follows the contract.
 */
export const DEFAULT_TOP_RATED_ROW_ON: boolean = (contract as unknown as { configDefaults: { topRatedRowOn?: boolean } }).configDefaults.topRatedRowOn ?? true;

type Doc = Record<string, unknown>;
const isObject = (value: unknown): value is Doc => typeof value === "object" && value !== null && !Array.isArray(value);

/** Why a rider document's topRatedRow is not valid (null = valid or absent). */
export function topRatedRowProblem(document: unknown): string | null {
  if (!isObject(document) || !("topRatedRow" in document)) return null;
  const row = document["topRatedRow"];
  if (!isObject(row)) return "topRatedRow must be an object { on }";
  if ("on" in row && typeof row["on"] !== "boolean") return "topRatedRow.on must be true or false";
  return null;
}

/** The served rider document: topRatedRow.on is always there (the stored value, else the default). */
export function withTopRatedRow(document: Doc, defaultOn: boolean = DEFAULT_TOP_RATED_ROW_ON): Doc {
  const row = isObject(document["topRatedRow"]) ? document["topRatedRow"] : {};
  const on = typeof row["on"] === "boolean" ? row["on"] : defaultOn;
  return { ...document, topRatedRow: { ...row, on } };
}
