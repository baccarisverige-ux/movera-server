/**
 * v0.18.219 (contract.json#oldPositionOffers; owner chose both A and B after v0.18.218). A driver has an OLD POSITION
 * when his stored position counts only by the re-send rule of v0.18.218 (drivers/fixAge.ts): measured more than 300 s
 * ago. He may be asleep or away from the phone, and an Exclusive offer nobody answers holds the ride. So:
 *   (A) his automatic Exclusive offer lives DispatchDocument.exclusive.oldPositionSeconds (5-30, default 8), or
 *       exclusive.seconds when that is shorter;
 *   (B) in the ranking he stands after every fresh-position driver who may take the trip and whose pickup distance is
 *       at most his own plus OLD_POSITION_SIMILAR_KM.
 * The contract copy does not carry these numbers yet (0.18.219 is a draft), so they live here.
 */
export const OLD_POSITION_SECONDS_DEFAULT = 8;
export const OLD_POSITION_SECONDS_RANGE: readonly [number, number] = [5, 30];
export const OLD_POSITION_SIMILAR_KM = 0.5;

const inRange = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= OLD_POSITION_SECONDS_RANGE[0] && v <= OLD_POSITION_SECONDS_RANGE[1];

/** exclusive.oldPositionSeconds of a dispatch document, read defensively: missing or out of range = 8. */
export function oldPositionSecondsOf(document: unknown): number {
  const v = (document as { exclusive?: { oldPositionSeconds?: unknown } } | null | undefined)?.exclusive?.oldPositionSeconds;
  return inRange(v) ? v : OLD_POSITION_SECONDS_DEFAULT;
}

/** (A) The seconds an automatic Exclusive offer lives: the zone's Exclusive seconds, shorter for an old position. */
export function exclusiveOfferSeconds(exclusiveSeconds: number, oldPosition: boolean, oldPositionSeconds: number): number {
  return oldPosition ? Math.min(exclusiveSeconds, oldPositionSeconds) : exclusiveSeconds;
}

/** PUT / publish of a dispatch document: why its exclusive.oldPositionSeconds is not valid (null = valid or absent). */
export function oldPositionSecondsProblem(document: unknown): string | null {
  const exclusive = (document as { exclusive?: unknown } | null | undefined)?.exclusive;
  if (typeof exclusive !== "object" || exclusive === null || !("oldPositionSeconds" in exclusive)) return null;
  return inRange((exclusive as { oldPositionSeconds: unknown }).oldPositionSeconds) ? null : `exclusive.oldPositionSeconds must be a whole number from ${OLD_POSITION_SECONDS_RANGE[0]} to ${OLD_POSITION_SECONDS_RANGE[1]}`;
}

/**
 * (B) `ranked` is in rankDrivers order (best first). Each old-position row moves down until it stands after every fresh
 * row that is not `out` and whose km is at most its own plus `similarKm`; the others keep their order, and old-position
 * rows keep their order among themselves. Nobody is removed. No old-position row = the same array.
 */
export function demoteOldPositions<T extends { km: number; out?: boolean; oldPosition?: boolean }>(ranked: T[], similarKm: number = OLD_POSITION_SIMILAR_KM): T[] {
  if (!ranked.some((r) => r.oldPosition)) return ranked;
  const keyed = ranked.map((row, n) => {
    let at = n;
    if (row.oldPosition) {
      for (let m = n + 1; m < ranked.length; m++) {
        const other = ranked[m]!;
        if (!other.oldPosition && !other.out && other.km <= row.km + similarKm) at = m;
      }
    }
    return { row, at, moved: at !== n ? 1 : 0, n };
  });
  return keyed.sort((a, b) => a.at - b.at || a.moved - b.moved || a.n - b.n).map((k) => k.row);
}
