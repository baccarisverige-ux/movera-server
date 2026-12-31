import { contract } from "../contract/contract.js";

/**
 * Contract v0.18.346 (contract.json#driverSound.offerSounds, driverOffers.push.native.offerSounds; owner ~19:20 UTC 30 Dec
 * "Yes, use all 10 + today's as no. 1", locked phone too): the 11 new-offer sounds. movera is today's sound and keeps
 * today's native values; the other 10 have their own Android channel, raw sound file and iOS .caf. A loud offer push uses
 * them ONLY when the driver saved that id (an old app build has only today's channel and cannot save a choice).
 */
type Native = { androidChannel: string; soundFile: string; iosSound: string };
const C = contract as unknown as { driverSound?: { offerSounds?: { ids?: string[] } }; driverOffers: { push: { native: { offerSounds?: Record<string, Native> } } } };

/** The 11 ids in the owner's order; the fallback is used only with a contract copy older than 0.18.346. */
export const OFFER_SOUND_IDS: readonly string[] = C.driverSound?.offerSounds?.ids ?? ["movera", "sonar", "echo", "hop", "twin", "ladder", "blip", "signal", "glide", "knock", "wave"];
export const OFFER_SOUND_START = "movera";
const NATIVE: Record<string, Native> = C.driverOffers.push.native.offerSounds ?? {};

export const isOfferSoundId = (value: unknown): value is string => typeof value === "string" && OFFER_SOUND_IDS.includes(value);

/** The per-sound native values of a saved choice, or null for today's sound (nothing saved, movera, or unknown). */
export function offerSoundNative(id: string | null | undefined): Native | null {
  if (id === null || id === undefined || id === OFFER_SOUND_START || !isOfferSoundId(id)) return null;
  return NATIVE[id] ?? null;
}
