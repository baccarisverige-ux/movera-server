/**
 * Contract 0.18.323 (contract.json#supportDesk.aiFirst.checks): a text of the AI is shown only when nothing here is wrong
 * with it; else a person takes over. The checks make a wrong text rarer, they cannot make it impossible.
 */
const MAX_TEXT = 1200;

const NUMBER = /\d{1,3}(?:[ \u00a0\u202f]\d{3})+(?:[.,]\d+)?|\d+(?:[.,]\d+)?/g;
/** Every number and clock time in a text, so that "93,00", "93.00" and "93" are one. */
function numbersOf(text: string): Set<string> {
  const times = text.match(/\b\d{1,2}:\d{2}\b/g) ?? [];
  const rest = text.replace(/\b\d{1,2}:\d{2}\b/g, " ");
  return new Set([...times, ...(rest.match(NUMBER) ?? []).map((n) => String(Number(n.replace(/[ \u00a0\u202f]/g, "").replace(",", "."))))]);
}

const CURRENCY = "(?:kronor|kronan|krona|kr|sek|euros?|eur|€|dinars?|tnd|dt)";
const PRICED = new RegExp(`€\\s?\\d[\\d\\s.,]*|\\d[\\d\\s.,]*${CURRENCY}(?![\\p{L}])`, "giu");
const PRICE_WORD = new RegExp(`(?<![\\p{L}])${CURRENCY}(?![\\p{L}])`, "iu");
const word = (...parts: string[]) => new RegExp(`(?<![\\p{L}])(?:${parts.join("|")})`, "iu");

const SPAN = "(?:sekund|minut|timm|tim|dag|dygn|second|hour|day|minute|heure|jour)";
const WRONG: readonly [why: string, pattern: RegExp][] = [
  // Injuries, violence, medicine: only the server's own emergency line and people speak about them.
  ["advice", word("hospital", "doctor", "nurse", "ambulance", "police", "medicin", "medic(?:al|ation)", "pill", "painkill", "first aid", "wound", "bleed", "bandage", "run away", "hit (?:him|her|them|back)", "fight", "defend yourself", "weapon", "sjukhus", "läkare", "vårdcentral", "ambulans", "polis", "läkemedel", "tablett", "värktablett", "första hjälpen", "sår(?![\\p{L}])", "såret", "blöd", "förband", "spring (?:ifrån|bort)", "slå (?:tillbaka|honom|henne)", "försvara dig", "vapen", "h[ôo]pital", "médecin", "docteur", "infirmi", "médicament", "comprimé", "premiers secours", "plaie", "blessure", "saign", "pansement", "fuyez", "frappez", "défendez-vous", "arme(?![\\p{L}])")],
  ["soon", word("soon", "shortly", "in a moment", "right away", `within\\s+\\S+\\s+${SPAN}`, "snart", "strax", "inom kort", "så fort", "genast", `inom\\s+\\S+\\s+${SPAN}`, "bientôt", "sous peu", "dès que possible", "plus brefs délais", "tout de suite", "tout à l['’]heure", `d['’]ici\\s+\\S+\\s+${SPAN}`)],
  ["question", /(?:solved|resolved|löst|résolue?)\s*\?/iu],
  ["promise", word("will (?:be )?refund", "refund you", "will (?:get|receive) (?:a |your )?(?:refund|money)", "money back", "compensat", "reimburs", "återbetalar", "att återbetala", "få (?:en )?återbetalning", "få (?:pengarna|tillbaka)", "ersättning", "kompens", "gottgör", "rembourser", "ser(?:a|ez|ont) rembours", "recevrez un rembours", "indemni", "dédommag")],
  ["receipt", word("(?:on|in) (?:your|the) receipt", "på (?:ditt |ert )?kvitto", "i (?:ditt |ert )?kvitto", "sur (?:votre|le|ton) reçu")],
  ["person", word("agents?(?![\\p{L}])", "human", "colleague", "support(?![\\p{L}])", "supporten", "staff", "representative", "customer service", "a (?:real )?person", "someone (?:at|from|will|else)", "medarbetare", "kolleg", "kundtjänst", "kundservice", "handläggare", "människa", "en person", "någon (?:på|från|kommer|annan)", "conseill", "collègue", "service client", "humain", "une personne", "quelqu['’]un")],
];

/** `known`: the facts and his own words, as they were sent. Returns why the text may not be shown, or null. */
export function wrongWithText(text: string, known: string): string | null {
  const said = text.trim();
  if (said === "") return "empty";
  if (said.length > MAX_TEXT) return "too_long";
  if (/\[(?:phone|email|number|address|name|coordinates)\]/i.test(said)) return "mask";
  if (/https?:|www\.|@|\b[a-z0-9-]+\.(?:se|com|net|org|fr|tn|io|app|eu|nu|info|test)\b/i.test(said)) return "link";
  const allowed = numbersOf(known);
  if ([...numbersOf(said)].some((n) => !allowed.has(n))) return "number";
  if (PRICE_WORD.test(said.replace(PRICED, " "))) return "money_words";
  return WRONG.find(([, pattern]) => pattern.test(said))?.[0] ?? null;
}
