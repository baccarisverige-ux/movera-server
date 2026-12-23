import { contract } from "../contract/contract.js";

/**
 * How many open Radar offers a driver may have now (CONTRACT.md §3.3; owner 2026-11-20, 2026-11-29, 2026-12-22): the zone's own numbers
 * (DriverAppConfig.offers.radarApp), by what he is doing. A missing or wrong value reads as the contract's default.
 *   - stopped, or driving with the list not locked: `full` (8) when the list is on, else the cards (`popup`), else 0;
 *   - driving with the list locked: the cards, `popupWhileDriving` (1) when popupSplitByDriving is on, else `popup` (2);
 *     cards off = 0.
 * It only says who may get one MORE: an offer he already has is never taken back. Radar only; Exclusive has its own rule.
 */
type RadarApp = { fullOn: boolean; full: number; fullLockWhileDriving: boolean; popupOn: boolean; popup: number; popupSplitByDriving: boolean; popupWhileDriving: number };
const D = (contract as unknown as { configDefaults: { offers: { radarApp: RadarApp } } }).configDefaults.offers.radarApp;

export function radarLimitOf(document: unknown, moving: boolean): number {
  const raw = ((document as { offers?: { radarApp?: Record<string, unknown> } } | null | undefined)?.offers?.radarApp ?? {}) as Record<string, unknown>;
  const yes = (k: "fullOn" | "fullLockWhileDriving" | "popupOn" | "popupSplitByDriving") => (typeof raw[k] === "boolean" ? raw[k] : D[k]);
  const num = (k: "full" | "popup" | "popupWhileDriving") => (typeof raw[k] === "number" && Number.isInteger(raw[k]) && raw[k] >= 0 ? raw[k] : D[k]);
  if (yes("fullOn") && !(moving && yes("fullLockWhileDriving"))) return num("full");
  if (!yes("popupOn")) return 0;
  return moving && yes("popupSplitByDriving") ? num("popupWhileDriving") : num("popup");
}
