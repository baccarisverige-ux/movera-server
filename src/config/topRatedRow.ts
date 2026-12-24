import { contract } from "../contract/contract.js";

/**
 * Contract v0.18.257 (contract.json#topRatedRow; RULE0 point 22, job J22, owner decision 180; no rating rule, decision
 * 152 stays): RiderAppConfig.topRatedRow { on }, the zone's switch for the rider app's top-rated drivers row. Stored in
 * the zone's rider document as the admin publishes it (the save's schema check refuses a non-boolean on); served
 * always, missing = configDefaults.topRatedRowOn (a document published before v0.18.257).
 */
export const DEFAULT_TOP_RATED_ROW_ON: boolean = (contract as unknown as { configDefaults: { topRatedRowOn?: boolean } }).configDefaults.topRatedRowOn ?? true;

type Doc = Record<string, unknown>;
const isObject = (value: unknown): value is Doc => typeof value === "object" && value !== null && !Array.isArray(value);

/** The served rider document: topRatedRow.on is always there (the stored value, else the default). */
export function withTopRatedRow(document: Doc): Doc {
  const row = isObject(document["topRatedRow"]) ? document["topRatedRow"] : {};
  const on = typeof row["on"] === "boolean" ? row["on"] : DEFAULT_TOP_RATED_ROW_ON;
  return { ...document, topRatedRow: { ...row, on } };
}
