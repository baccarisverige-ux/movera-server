/**
 * Contract v0.18.196 (contract.json#sentry.scrub, fixtures/sentry_scrub.json; owner 2026-12-02: Sentry never receives a
 * name, phone, e-mail, address, coordinates or search text). One rule set, the same in the server, the admin panel and
 * both apps (Dart port: sentry_scrub.dart):
 * 1. risky keys, matched on whole words of the key (camelCase, snake_case, dots and dashes split): name, firstname,
 *    lastname, surname, fullname, displayname, username, address, street, pickup, dropoff, destination, email, mail,
 *    phone, mobile, tel, msisdn, number, lat, lng, lon, latitude, longitude, coord(s), coordinates, x, y, query,
 *    fragment, search, q -> the whole value [redacted] (in maps, quoted JSON and key: / key= text);
 * 2. e-mails (@, %40, %2540, (at)) -> [email]; 3. the ?query of a URL or path is dropped;
 * 4. coordinates (pairs with a comma or a space, [lat,lng] arrays, "lat 59.3") -> [geo] / [redacted];
 * 5. street + number (Swedish, French, English forms, torg / strand) and postcode + town -> [address];
 * 6. phones: + country code (also "(0)"), 00 country code, or a 0-number of 8-11 digits -> [phone];
 *    never epoch ms, ids, IPv4, ports or durations;
 * 7. JSON parse errors lose their whole message; deeper than 8 levels -> [redacted] (fail closed).
 * Limit: free-text names without a key ("for Anna Svensson") cannot be found by a pattern; the apps never put names
 * in messages, and exception values of JSON parse errors are dropped whole.
 */
const RISKY = new Set(["name", "firstname", "lastname", "surname", "fullname", "displayname", "username", "address", "street", "pickup", "dropoff", "destination", "email", "mail", "phone", "mobile", "tel", "msisdn", "number", "lat", "lng", "lon", "latitude", "longitude", "coord", "coords", "coordinates", "x", "y", "query", "fragment", "search", "q"]);
const MAX_DEPTH = 8;

/** True when one word of the key is risky (riderName, rider_name, http.query; not latency, Platform, LateInitializationError). */
export function riskyKey(key: string): boolean {
  const words = key.replace(/([a-z0-9])([A-Z])/g, (_m, a: string, b: string) => `${a} ${b}`).toLowerCase().split(/[^a-z0-9]+/);
  return words.some((w) => RISKY.has(w)) || RISKY.has(key.toLowerCase().replace(/[^a-z]/g, ""));
}

const QUOTED = /"([A-Za-z_][A-Za-z0-9_.-]{0,40})"(\s*:\s*)("(?:[^"\\]|\\.)*"|\[[^\]]*\]|[^,}\]\n]+)/g;
const BARE = /\b([A-Za-z_][A-Za-z0-9_.-]{0,40})(\s*[:=]\s*)(?!"?\[redacted\])(\[[^\]]*\]|[^,;&}\]\n]+)/g;
const WORD_GEO = /\b(lat|latitude|lng|lon|long|longitude)(\s+)-?\d{1,3}\.\d+/gi;
const EMAIL = /[A-Za-z0-9._%+-]+(?:@|%2540|%40|\s?\(at\)\s?)[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gi;
const QUERY = /((?:https?:\/\/[^\s/?#]+)?\/[^\s?#"']*)\?[^\s#"']*/g;
const GEO = /-?\d{1,3}\.\d{3,}(?:\s*,\s*|\s+)-?\d{1,3}\.\d{3,}/g;
const GEO_ARRAY = /\[\s*-?\d{1,2}\.\d{2,}\s*,\s*-?\d{1,3}\.\d{2,}\s*\]/g;
const STREET = /[A-Za-zÅÄÖåäöÉéÈèÜü-]*(?:gatan|gata|vägen|väg|gränd|torget|torg|strand|plan|allén|stigen|backen|street|road|avenue|lane|drive)\s+\d+[A-Za-z]?\b/gi;
const FR_STREET = /\b\d+(?:\s?(?:bis|ter))?,?\s+(?:rue|avenue|boulevard|bd|allée|place|chemin|impasse|quai)\s+[^,;\n]+/gi;
const POSTCODE = /\b(?:\d{3}\s\d{2}|\d{5})\s+[A-ZÅÄÖÉ][a-zåäöéèü]+(?:-[A-Z][a-zåäöéèü]+)?\b/g;
const PHONE = /(?:\+\d{1,3}\s?(?:\(0\)\s?)?(?:[\s.-]?\d){6,12}|\b0\d(?:[\s.-]?\d){7,12})\b/g;

export function scrubText(text: string): string {
  return text
    .replace(QUOTED, (m, k: string, sep: string) => (riskyKey(k) ? `"${k}"${sep}"[redacted]"` : m))
    .replace(BARE, (m, k: string, sep: string) => (riskyKey(k) ? `${k}${sep}[redacted]` : m))
    .replace(WORD_GEO, (_m, k: string, sp: string) => `${k}${sp}[redacted]`)
    .replace(EMAIL, "[email]")
    .replace(QUERY, (_m, path: string) => path)
    .replace(GEO_ARRAY, "[geo]")
    .replace(GEO, "[geo]")
    .replace(STREET, "[address]")
    .replace(FR_STREET, "[address]")
    .replace(POSTCODE, "[address]")
    .replace(PHONE, "[phone]");
}

/** Deep: a risky key's value -> [redacted]; every other string through scrubText; deeper than 8 -> [redacted]. */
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
