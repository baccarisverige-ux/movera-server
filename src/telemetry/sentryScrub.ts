/**
 * Contract v0.18.196 (contract.json#sentry.scrub, fixtures/sentry_scrub.json; owner 2026-12-02: Sentry never receives a
 * name, phone, e-mail, address, coordinates or search text). One rule set, the same in the server, the admin panel and
 * both apps (Dart port: sentry_scrub.dart):
 * 0. scrub first, then cut to 8192 characters at a space with [truncated] (never inside an e-mail or phone); the ?query
 *    of every token with a / is dropped first (linear);
 * 1. risky keys, matched on whole words of the key (camelCase, snake_case, dots, dashes; not latency, Platform,
 *    LateInitializationError) -> the whole value [redacted], in maps and in text ("key", 'key' or key, then : or =;
 *    an object or array value is redacted whole). A non-risky key's value is scanned on, so nested and array values
 *    ({"rider":{"name":..}}, {"stops":[{"lat":..}]}, Dart Map.toString) are covered;
 * 2. e-mails (@, %40, %2540, (at), [at]; non-ASCII local parts) -> [email]; 3. the ?query of a URL or path is dropped;
 * 4. coordinates (pairs with comma, semicolon or space, decimal commas, [lat,lng], N/E forms, DMS) -> [geo];
 * 5. street + number (Swedish, French, English), "nr 7", postcode + town -> [address];
 * 6. phones: +cc (with (0) or an area code in brackets), 00cc, 46 / 33 + 8-10 digits, (070) ..., 0-numbers of 8-13
 *    digits -> [phone]; never epoch ms, plain ids, IPv4, ports or durations;
 * 7. JSON parse errors lose their whole message; deeper than 8 levels -> [redacted] (fail closed).
 * Limit: a free-text name without a key ("for Anna Svensson") cannot be found by a pattern.
 */
const RISKY = new Set(["name", "firstname", "lastname", "surname", "fullname", "displayname", "username", "namn", "nom", "prénom", "prenom", "address", "adress", "street", "pickup", "dropoff", "destination", "from", "to", "email", "mail", "phone", "telefon", "mobile", "tel", "msisdn", "number", "lat", "lng", "lon", "latitude", "longitude", "coord", "coords", "coordinates", "x", "y", "query", "fragment", "search", "q", "rider", "passenger"]);
const MAX_DEPTH = 8;
export const MAX_TEXT = 8192;

/** True when one word of the key is risky (riderName, rider_name, http.query; not latency, Platform). */
export function riskyKey(key: string): boolean {
  const words = key.replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, (_m, a: string, b: string) => `${a} ${b}`).toLowerCase().split(/[^\p{L}\p{N}]+/u);
  return words.some((w) => RISKY.has(w)) || RISKY.has(key.toLowerCase().replace(/[^\p{L}]/gu, ""));
}

const KEY_AT = /(["']?)([\p{L}_][\p{L}\p{N}_.-]{0,40})\1(\s*[:=]\s*)/gu;
const OPEN: Record<string, string> = { "{": "}", "[": "]" };

/** The end of the value that starts at i: a quoted string, a balanced object / array, or up to , ; & } ] or a new line. */
function valueEnd(text: string, i: number): number {
  const c = text[i];
  if (c === '"' || c === "'") {
    for (let j = i + 1; j < text.length; j++) {
      if (text[j] === "\\") j++;
      else if (text[j] === c) return j + 1;
    }
    return text.length;
  }
  if (c !== undefined && OPEN[c]) {
    let depth = 0;
    for (let j = i; j < text.length; j++) {
      if (text[j] === "{" || text[j] === "[") depth++;
      else if ((text[j] === "}" || text[j] === "]") && --depth === 0) return j + 1;
    }
    return text.length;
  }
  let j = i;
  while (j < text.length && !",;&}]\n".includes(text[j]!)) j++;
  return j;
}

/** Risky key: value -> [redacted] (quoted value keeps its quote); other keys: scanning goes on inside the value. */
function scrubPairs(text: string): string {
  let out = "";
  let last = 0;
  KEY_AT.lastIndex = 0;
  for (let m = KEY_AT.exec(text); m !== null; m = KEY_AT.exec(text)) {
    if (m.index < last) continue;
    if (!riskyKey(m[2]!)) continue;
    const start = m.index + m[0].length;
    if (text.startsWith("[redacted]", start) || text.startsWith('"[redacted]"', start)) continue;
    const end = valueEnd(text, start);
    const q = text[start] === '"' || text[start] === "'" ? text[start]! : "";
    out += text.slice(last, start) + `${q}[redacted]${q}`;
    last = end;
    KEY_AT.lastIndex = end;
  }
  return out + text.slice(last);
}

const WORD_GEO = /\b(lat|latitude|lng|lon|long|longitude)(\s+)-?\d{1,3}[.,]\d+/giu;
const EMAIL = /[\p{L}\p{N}._%+-]{1,64}(?:@|%2540|%40|\s?[([]at[)\]]\s?)[\p{L}\p{N}.-]+\.[A-Za-z]{2,}/giu;
/** Linear: every whitespace / quote separated token with a / and a ? loses everything from the ?. */
const TOKEN_Q = /[^\s"']+/g;
const dropQuery = (s: string) => s.replace(TOKEN_Q, (tok) => (tok.includes("?") && tok.includes("/") ? tok.slice(0, tok.indexOf("?")) : tok));
const DMS = /\d{1,3}°\s?\d{1,2}['′]\s?\d{1,2}(?:[.,]\d+)?["″]?\s?[NSEWÖV]?/gu;
const NE = /(?:\b[NS]\s?\d{1,3}(?:[.,]\d+)?°?[,\s]+[EWÖV]\s?\d{1,3}(?:[.,]\d+)?°?|\b\d{1,3}(?:[.,]\d+)?°?\s?[NS][,\s]+\d{1,3}(?:[.,]\d+)?°?\s?[EWÖV])\b/gu;
const GEO_ARRAY = /\[\s*-?\d{1,2}\.\d{2,}\s*,\s*-?\d{1,3}\.\d{2,}\s*\]/g;
const GEO = /-?\d{1,3}\.\d{2,}\s*[,;]\s*-?\d{1,3}\.\d{2,}|-?\d{1,3},\d{3,}\s+-?\d{1,3},\d{3,}|-?\d{1,3}\.\d{3,}\s+-?\d{1,3}\.\d{3,}/g;
const STREET = /[\p{L}-]{0,30}(?:gatan|gata|vägen|väg|gränd|torget|torg|strand|kajen|plan|allén|stigen|backen|street|road|avenue|lane|drive)\s+\d+[A-Za-z]?\b/giu;
const EN_STREET = /\b\d+[A-Za-z]?\s+(?:[A-Z][a-z]+\s+){1,3}(?:Street|St|Road|Rd|Avenue|Ave|Lane|Drive|Way|Place)\b/g;
const FR_STREET = /\b\d+(?:\s?(?:bis|ter))?,?\s+(?:rue|avenue|boulevard|bd|allée|place|chemin|impasse|quai)\s+[^,;\n]+/giu;
const NR = /\bnr\.?\s?\d+[A-Za-z]?\b/gi;
const POSTCODE = /\b(?:\d{3}\s\d{2}|\d{5})\s+\p{Lu}\p{Ll}+(?:-\p{Lu}\p{Ll}+)?/gu;
const PHONE = /(?:\+\d{1,3}\s?(?:\(\d{1,4}\)\s?)?(?:[\s.-]?\d){6,12}|\(0\d{1,3}\)\s?(?:[\s.-]?\d){5,8}|\b(?:46|33)\d{8,10}|\b0\d(?:[\s.-]?\d){6,12})\b/g;

/** Cut at a whitespace before `max` (never inside a word, an e-mail or a phone); no whitespace = all of it goes. */
export function cutAtSpace(s: string, max: number): string {
  if (s.length <= max) return s;
  const at = Math.max(s.lastIndexOf(" ", max), s.lastIndexOf("\n", max));
  return `${at > 0 ? s.slice(0, at) : ""}[truncated]`;
}

/** Scrub first (on at most 64 KB, cut at a space), then cut the result to 8192 at a space. */
export function scrubText(input: string): string {
  const text = dropQuery(cutAtSpace(input, 65536));
  return cutAtSpace(scrubInner(text), MAX_TEXT);
}

function scrubInner(text: string): string {
  return scrubPairs(text)
    .replace(WORD_GEO, (_m, k: string, sp: string) => `${k}${sp}[redacted]`)
    .replace(EMAIL, "[email]")
    .replace(DMS, "[geo]")
    .replace(NE, "[geo]")
    .replace(GEO_ARRAY, "[geo]")
    .replace(GEO, "[geo]")
    .replace(STREET, "[address]")
    .replace(EN_STREET, "[address]")
    .replace(FR_STREET, "[address]")
    .replace(NR, "[address]")
    .replace(POSTCODE, "[address]")
    .replace(PHONE, "[phone]");
}

/** Deep: a risky key's value -> [redacted]; other values scanned on; deeper than 8 -> [redacted] (fail closed). */
export function scrubValue(value: unknown, key: string | null = null, depth = 0): unknown {
  if (key !== null && riskyKey(key)) return "[redacted]";
  if (typeof value === "string") return scrubText(value);
  if (value === null || typeof value !== "object") return value;
  if (depth >= MAX_DEPTH) return "[redacted]";
  if (Array.isArray(value)) return value.map((v) => scrubValue(v, null, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = scrubValue(v, k, depth + 1);
  return out;
}

/** An exception value: JSON parse errors lose it whole (they quote the input). */
export const scrubExceptionValue = (type: string | undefined, value: string) =>
  /FormatException|SyntaxError|JSON/i.test(`${type ?? ""} ${value.slice(0, 40)}`) ? "[redacted]" : scrubText(value);
