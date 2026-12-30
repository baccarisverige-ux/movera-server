/**
 * Contract 0.18.323 (contract.json#supportDesk.aiFirst.words): every word the server itself writes in the AI's part of a
 * conversation. English: the owner's film (2026-12-25). Swedish and French wait for his yes; they stand only here.
 */
import type { EmergencyNumber } from "../../config/emergencyNumbers.js";

export type Lang = "sv" | "fr" | "en";
export const LANGS: readonly Lang[] = ["sv", "fr", "en"];
export const isLang = (v: unknown): v is Lang => (LANGS as readonly unknown[]).includes(v);

/** The writer's name beside every message of the AI, the same in every language: Orbit (owner 2026-12-29, choice a; contract 0.18.345). */
export const AI_NAME = "Orbit";

export const WORDS: Record<"question" | "yes" | "no" | "understood" | "handOver" | "wantPerson", Record<Lang, string>> = {
  /** Under a full answer only, never under a question of the AI. */
  question: { en: "Is your problem solved?", sv: "Är ditt problem löst?", fr: "Votre problème est-il résolu ?" },
  yes: { en: "Yes", sv: "Ja", fr: "Oui" },
  no: { en: "No", sv: "Nej", fr: "Non" },
  /** The hand-over after No, or when he asked for a person. */
  understood: { en: "I understand. I am passing you to an agent.", sv: "Jag förstår. Jag lämnar över till en medarbetare.", fr: "Je comprends. Je vous mets en relation avec un agent." },
  /** The hand-over for every other reason. */
  handOver: { en: "I am passing you to an agent.", sv: "Jag lämnar över till en medarbetare.", fr: "Je vous mets en relation avec un agent." },
  /** Under an answer in danger, in place of the question above. WAITS FOR THE OWNER in all three languages. */
  wantPerson: { en: "Do you want to talk to an agent?", sv: "Vill du prata med en medarbetare?", fr: "Voulez-vous parler à un agent ?" },
};

/** The words of the rider app's Ride Check card (rcCall112Now, rcCall112NowBody), with the country's own first number, as SOS. */
const EMERGENCY: Record<Lang, { call: string; body: string; colon: string }> = {
  en: { call: "Call {number} now", body: "If someone is hurt or in danger, call emergency services.", colon: ": " },
  sv: { call: "Ring {number} nu", body: "Om någon är skadad eller i fara, ring räddningstjänsten.", colon: ": " },
  fr: { call: "Appelez le {number} maintenant", body: "Si quelqu'un est blessé ou en danger, appelez les secours.", colon: " : " },
};
/** The server's own first line in danger; a country with more than one number (Tunisia) has the others under it, by name. */
export function emergencyLine(numbers: readonly EmergencyNumber[], lang: Lang): string {
  const { call, body, colon } = EMERGENCY[lang];
  return [call.replace("{number}", numbers[0]!.number), body, ...numbers.slice(1).map((n) => `${n.label[lang]}${colon}${n.number}`)].join("\n");
}

/** A text of the AI as it wrote it: without the server's emergency line in front and without the server's question under it. */
export function aiWordsOf(text: string): string {
  const parts = text.split("\n\n");
  if (LANGS.some((l) => parts[0]!.split("\n")[1] === EMERGENCY[l].body)) parts.shift();
  if (LANGS.some((l) => [WORDS.question[l], WORDS.wantPerson[l]].includes(parts.at(-1)!))) parts.pop();
  return parts.join("\n\n");
}

const only = (text: string) => text.normalize("NFC").toLowerCase().replace(/[^\p{L}]+/gu, " ").trim();
/** A whole message that is only Yes or No, in any of the three languages (an app without the buttons); else null. */
export function yesOrNo(text: string): boolean | null {
  const said = only(text);
  if (LANGS.some((l) => only(WORDS.yes[l]) === said)) return true;
  return LANGS.some((l) => only(WORDS.no[l]) === said) ? false : null;
}
/** So many words after which a sentence that begins with Yes is no longer only an answer. */
const YES_WORDS = 6;
/** Under "Do you want to talk to an agent?": also a short sentence that begins with Yes ("Yes please", "Ja tack, gärna"). */
export function wantsPerson(text: string): boolean {
  const words = only(text).split(" ");
  return words.length <= YES_WORDS && LANGS.some((l) => only(WORDS.yes[l]) === words[0]);
}
