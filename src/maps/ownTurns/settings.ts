import { liveDocument } from "../../config/service.js";
import type { Executor } from "../../db/db.js";

/**
 * contract.json#ownTurns.setting (design point 3): DispatchDocument.ownTurns { on } per zone, or per country as the
 * country standard, beside liveTraffic. Missing, or anything but { on: true }, = OFF. No database step for it.
 */
export function ownTurnsProblem(document: unknown): string | null {
  if (document === null || typeof document !== "object" || !("ownTurns" in document)) return null;
  const value = (document as { ownTurns: unknown }).ownTurns;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return "ownTurns must be an object { on }";
  const keys = Object.keys(value);
  if (typeof (value as { on?: unknown }).on !== "boolean" || keys.some((k) => k !== "on")) return "ownTurns must be { on: true | false } and nothing else";
  return null;
}

/** The zone's switch (its own document, else the country standard it follows); missing = false. */
export async function ownTurnsOn(ex: Executor, zoneId: string): Promise<boolean> {
  const live = await liveDocument<{ ownTurns?: unknown }>(ex, "dispatch", zoneId);
  const value = live?.document.ownTurns as { on?: unknown } | undefined;
  return value !== null && typeof value === "object" && value.on === true;
}
