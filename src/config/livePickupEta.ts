import { contract } from "../contract/contract.js";

/**
 * v0.18.203 (contract.json#livePickupEta.setting): DispatchDocument.livePickupEta is checked here on PUT / publish (so the
 * rule holds whatever contract copy the schema check reads): an object of { on, pollAfterSeconds, staleAfterSeconds,
 * freshFixSeconds }, whole numbers in their ranges, and staleAfterSeconds greater than pollAfterSeconds.
 */
type Range = { min: number; max: number; default: number };
const RANGES = (contract as unknown as { livePickupEta: { settingRanges: Record<string, Range> } }).livePickupEta.settingRanges;
const KEYS = ["on", "pollAfterSeconds", "staleAfterSeconds", "freshFixSeconds"];

export function livePickupEtaProblem(document: unknown): string | null {
  if (typeof document !== "object" || document === null || !("livePickupEta" in document)) return null;
  const own = (document as Record<string, unknown>)["livePickupEta"];
  if (typeof own !== "object" || own === null || Array.isArray(own)) return "livePickupEta must be an object";
  const o = own as Record<string, unknown>;
  for (const key of Object.keys(o)) if (!KEYS.includes(key)) return `livePickupEta.${key} is not a field`;
  if (typeof o["on"] !== "boolean") return "livePickupEta.on must be true or false";
  for (const [key, r] of Object.entries(RANGES)) {
    const v = o[key];
    if (v === undefined) continue;
    if (typeof v !== "number" || !Number.isInteger(v) || v < r.min || v > r.max) return `livePickupEta.${key} must be a whole number from ${r.min} to ${r.max}`;
  }
  const poll = (o["pollAfterSeconds"] as number | undefined) ?? RANGES["pollAfterSeconds"]!.default;
  const stale = (o["staleAfterSeconds"] as number | undefined) ?? RANGES["staleAfterSeconds"]!.default;
  if (stale <= poll) return "livePickupEta.staleAfterSeconds must be greater than pollAfterSeconds";
  return null;
}
