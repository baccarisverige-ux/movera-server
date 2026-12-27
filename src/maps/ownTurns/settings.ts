import { liveDocument } from "../../config/service.js";
import type { Executor } from "../../db/db.js";

/**
 * contract.json#ownTurns.setting (design point 3; the owner 2026-12-26 "Don't start it off, start it on"):
 * DispatchDocument.ownTurns { on } per zone, or per country as the country standard, beside liveTraffic. Missing = ON;
 * only { on: false } switches it off. What holds the turns back is the route server's address (OWN_ROUTES_URL): without
 * it everything is as before. No database step for it.
 */
export function ownTurnsProblem(document: unknown): string | null {
  if (document === null || typeof document !== "object" || !("ownTurns" in document)) return null;
  const value = (document as { ownTurns: unknown }).ownTurns;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return "ownTurns must be an object { on }";
  const keys = Object.keys(value);
  if (typeof (value as { on?: unknown }).on !== "boolean" || keys.some((k) => k !== "on")) return "ownTurns must be { on: true | false } and nothing else";
  return null;
}

/** The switch in one dispatch document: only { on: false } is off; missing (or no document) is on. */
export function ownTurnsOnIn(document: unknown): boolean {
  const value = document !== null && typeof document === "object" ? (document as { ownTurns?: unknown }).ownTurns : undefined;
  return !(value !== null && typeof value === "object" && (value as { on?: unknown }).on === false);
}

/** The zone's switch (its own document, else the country standard it follows). */
export async function ownTurnsOn(ex: Executor, zoneId: string): Promise<boolean> {
  const live = await liveDocument<{ ownTurns?: unknown }>(ex, "dispatch", zoneId);
  return ownTurnsOnIn(live?.document ?? null);
}
