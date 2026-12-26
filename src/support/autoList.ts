import { contract } from "../contract/contract.js";
import { ApiError } from "../http/errors.js";

/** Contract v0.18.231 (contract.json#supportDesk.autoMessages): the list of automatic messages an admin saves per country. */
export type AutoWhen = "person_wrote" | "support_took" | "support_silent" | "person_silent" | "finished" | "reopened";
export type AutoMessage = { id: string; when: AutoWhen; on: boolean; minutes?: number; text: { sv: string; fr: string; en: string } };

/** The tickets nobody is written to: the account is closed. */
export const DELETION_CATEGORY = (contract as unknown as { deletionFollowUp: { category: string } }).deletionFollowUp.category;
const SPEC = (contract as unknown as { supportDesk: { autoMessages: { when: AutoWhen[]; defaults: AutoMessage[] } } }).supportDesk.autoMessages;
export const AUTO_DEFAULTS: readonly AutoMessage[] = SPEC.defaults;
/** 0.18.299 `reopened`: not one of the standard messages; it is in a country's list only when staff put it there. */
const WHEN: readonly AutoWhen[] = [...new Set<AutoWhen>([...SPEC.when, "reopened"])];
export const SILENCES: readonly AutoWhen[] = ["support_silent", "person_silent"];
/** The moments with a staff member: only their texts may name him. */
export const NAMED: readonly AutoWhen[] = ["support_took", "finished"];
export const NAME = "{name}";
const LANGS = ["sv", "fr", "en"] as const;
const MAX_MESSAGES = 30;
const MAX_MINUTES = 10_080;
const MAX_TEXT = 1000;

function invalid(id: string, message: string, reason = "auto_message_invalid"): ApiError {
  return new ApiError("invalid_request", `Automatic message ${id}: ${message}`, { reason, details: [`message:${id}`] });
}
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** SupportSettings.autoMessages of a PUT (autoMessages.limits, ids, name), or 400 naming the message. */
export function checkAutoMessages(raw: unknown): AutoMessage[] {
  if (!Array.isArray(raw) || raw.length > MAX_MESSAGES) throw new ApiError("invalid_request", `autoMessages is a list of at most ${MAX_MESSAGES} messages.`, { reason: "auto_message_invalid", details: ["autoMessages"] });
  const seen = new Set<string>();
  return raw.map((m: unknown, i) => {
    const id = isObject(m) && typeof m["id"] === "string" ? m["id"].slice(0, 40) : String(i + 1);
    if (!isObject(m) || typeof m["id"] !== "string" || !/^[A-Za-z0-9_-]{1,40}$/.test(m["id"])) throw invalid(id, "it needs an id of 1-40 characters A-Z a-z 0-9 _ -.");
    if (seen.has(id)) throw invalid(id, "another message has the same id.");
    seen.add(id);
    for (const key of Object.keys(m)) if (!["id", "when", "on", "minutes", "text"].includes(key)) throw invalid(id, `${key.slice(0, 40)} is not a field.`);
    const when = m["when"] as AutoWhen;
    if (!WHEN.includes(when)) throw invalid(id, `when is one of ${WHEN.join(", ")}.`);
    // The standard ids and `reopened` are their `when`; a message with one of these ids has the same word as its `when`.
    if ((WHEN as readonly string[]).includes(id) && id !== when) throw invalid(id, `this id belongs to the standard message ${id}.`);
    if (typeof m["on"] !== "boolean") throw invalid(id, "on is true or false.");
    const minutes = m["minutes"];
    if (SILENCES.includes(when) ? !(typeof minutes === "number" && Number.isInteger(minutes) && minutes >= 1 && minutes <= MAX_MINUTES) : minutes !== undefined) {
      throw invalid(id, SILENCES.includes(when) ? `minutes is a whole number from 1 to ${MAX_MINUTES}.` : "minutes belong only to a silence.");
    }
    const text = m["text"];
    if (!isObject(text) || Object.keys(text).some((k) => !(LANGS as readonly string[]).includes(k))) throw invalid(id, "text is { sv, fr, en }.");
    const read = (lang: (typeof LANGS)[number]): string => {
      const value = text[lang];
      const clean = typeof value === "string" ? value.trim() : "";
      if (clean.length < 1 || clean.length > MAX_TEXT) throw invalid(id, `text.${lang} is 1-${MAX_TEXT} characters.`);
      if (clean.includes(NAME) && !NAMED.includes(when)) throw invalid(id, `${NAME} is allowed only when a staff member took or finished the chat.`, "auto_message_name_not_allowed");
      return clean;
    };
    return { id, when, on: m["on"], ...(minutes !== undefined ? { minutes: minutes as number } : {}), text: { sv: read("sv"), fr: read("fr"), en: read("en") } };
  });
}
