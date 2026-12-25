/**
 * Contract 0.18.323 (contract.json#supportDesk.aiFirst.words): every word the server itself writes in the AI's part of a
 * conversation. English: the owner's film (2026-12-25). Swedish and French wait for his yes; they stand only here.
 */
export type Lang = "sv" | "fr" | "en";
export const LANGS: readonly Lang[] = ["sv", "fr", "en"];
export const isLang = (v: unknown): v is Lang => (LANGS as readonly unknown[]).includes(v);

/** The writer's name beside every message of the AI, the same in every language. */
export const AI_NAME = "Movera AI assistant";

export const WORDS: Record<"question" | "yes" | "no" | "understood" | "handOver", Record<Lang, string>> = {
  /** Under a full answer only, never under a question of the AI. */
  question: { en: "Is your problem solved?", sv: "Är ditt problem löst?", fr: "Votre problème est-il résolu ?" },
  yes: { en: "Yes", sv: "Ja", fr: "Oui" },
  no: { en: "No", sv: "Nej", fr: "Non" },
  /** The hand-over after No, or when he asked for a person. */
  understood: { en: "I understand. I am passing you to an agent.", sv: "Jag förstår. Jag lämnar över till en medarbetare.", fr: "Je comprends. Je vous mets en relation avec un agent." },
  /** The hand-over for every other reason. */
  handOver: { en: "I am passing you to an agent.", sv: "Jag lämnar över till en medarbetare.", fr: "Je vous mets en relation avec un agent." },
};

const only = (text: string) => text.normalize("NFC").toLowerCase().replace(/[^\p{L}]+/gu, " ").trim();
/** A whole message that is only Yes or No, in any of the three languages (an app without the buttons); else null. */
export function yesOrNo(text: string): boolean | null {
  const said = only(text);
  if (LANGS.some((l) => only(WORDS.yes[l]) === said)) return true;
  return LANGS.some((l) => only(WORDS.no[l]) === said) ? false : null;
}
