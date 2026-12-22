import type { Lang } from "./noticeLanguage.js";

/**
 * A notice in every language (audit 2026-11-20 N4, then every other driver notice): the row keeps sv, fr and en in
 * data.texts, so the bell reads in the reader's language of today (service.ts notificationView). One function builds all
 * three, so every language gets the same names, amounts and dates. What a person typed (a reason, a note) goes in as is.
 */
export type NoticeText = { title: string; body: string };
export type NoticeTexts = { title: Record<Lang, string>; body: Record<Lang, string> };

export function noticeTexts(lang: Lang, textIn: (lang: Lang) => NoticeText): NoticeText & { texts: NoticeTexts } {
  const sv = textIn("sv"), fr = textIn("fr"), en = textIn("en");
  const texts = { title: { sv: sv.title, fr: fr.title, en: en.title }, body: { sv: sv.body, fr: fr.body, en: en.body } };
  return { title: texts.title[lang], body: texts.body[lang], texts };
}

const NAMELESS: Record<Lang, string> = { sv: "En förare", fr: "Un chauffeur", en: "A driver" };

/** A driver's name in a notice. No first name: "A driver" in the reader's language, never his last name, e-mail or phone. */
export function driverNameIn(lang: Lang, driver: { first_name: string; last_name: string }): string {
  return driver.first_name.trim() ? `${driver.first_name} ${driver.last_name}`.trim() : NAMELESS[lang];
}

const FROM: Record<Lang, { named: (name: string) => string; nameless: string }> = {
  sv: { named: (name) => `från ${name}`, nameless: "från en förare" },
  fr: { named: (name) => `envoyée par ${name}`, nameless: "envoyée par un chauffeur" },
  en: { named: (name) => `from ${name}`, nameless: "from a driver" },
};

/** A request "from <driver>" inside a sentence: the nameless driver in small letters. French "envoyée par": a name never follows "de" (de / d’). */
export function fromDriverIn(lang: Lang, driver: { first_name: string; last_name: string }): string {
  return driver.first_name.trim() ? FROM[lang].named(driverNameIn(lang, driver)) : FROM[lang].nameless;
}
