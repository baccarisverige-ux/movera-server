/**
 * Contract v0.18.196 (contract.json#sentry.scrub, fixtures/sentry_scrub.json; owner 2026-12-02: Sentry never receives a
 * name, phone, e-mail, address or coordinates). One rule set, the same in the server, the admin panel and both apps:
 * 1. a value under a risky key (the key contains name, address, street, pickup, dropoff, destination, email, phone, lat,
 *    lng, lon or coord; quoted JSON keys and key: / key= text too) -> [redacted], whatever it holds;
 * 2. e-mails (also %40-encoded) -> [email]; 3. the query of a URL or path is dropped (search text);
 * 4. coordinate pairs -> [geo]; 5. street addresses and postcode + town -> [address];
 * 6. phone numbers: + and a country code, or a 06 / 07 mobile -> [phone] (never epoch ms, ids or IPv4).
 * JSON parse errors (FormatException / SyntaxError) lose their whole message ([redacted]): they quote the input.
 */
export const RISKY_KEY = /(name|address|street|pickup|dropoff|destination|email|phone|lat|lng|lon|coord)/i;
const KEY = "[A-Za-z_]*(?:name|address|street|pickup|dropoff|destination|email|phone|lat|lng|lon|coord)[A-Za-z_]*";
const QUOTED = new RegExp(`"(${KEY})"(\\s*:\\s*)("(?:[^"\\\\]|\\\\.)*"|[^,}\\]\\n]+)`, "gi");
const BARE = new RegExp(`\\b(${KEY})(\\s*[:=]\\s*)(?!"?\\[redacted\\])([^,;&}\\]\\n]+)`, "gi");
const EMAIL = /[A-Za-z0-9._%+-]+(?:@|%40)[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gi;
const QUERY = /((?:https?:\/\/[^\s/?#]+)?\/[^\s?#"']*)\?[^\s#"']*/g;
const GEO = /-?\d{1,3}\.\d{3,}\s?,\s?-?\d{1,3}\.\d{3,}/g;
const STREET = /\b[A-Za-zÅÄÖåäöÉéÈèÜü-]+(?:gatan|vägen|gränd|torget|plan|allén|stigen|backen|street|road|avenue)\s+\d+[A-Za-z]?\b/gi;
const FR_STREET = /\b\d+(?:\s?(?:bis|ter))?,?\s+(?:rue|avenue|boulevard|bd|allée|place|chemin|impasse|quai)\s+[^,;\n]+/gi;
const POSTCODE = /\b(?:\d{3}\s\d{2}|\d{5})\s+[A-ZÅÄÖÉ][A-Za-zÅÄÖåäöÉéèü-]+/g;
const PHONE = /(?:\+\d{1,3}(?:[\s.-]?\d){6,12}|\b0[67](?:[\s.-]?\d){8})\b/g;

export function scrubText(text: string): string {
  return text
    .replace(QUOTED, (_m, k: string, sep: string) => `"${k}"${sep}"[redacted]"`)
    .replace(BARE, (_m, k: string, sep: string) => `${k}${sep}[redacted]`)
    .replace(EMAIL, "[email]")
    .replace(QUERY, (_m, path: string) => path)
    .replace(GEO, "[geo]")
    .replace(STREET, "[address]")
    .replace(FR_STREET, "[address]")
    .replace(POSTCODE, "[address]")
    .replace(PHONE, "[phone]");
}

/** Deep: a risky key's value -> [redacted]; every other string through scrubText. */
export function scrubValue(value: unknown, key: string | null = null, depth = 0): unknown {
  if (key !== null && RISKY_KEY.test(key)) return "[redacted]";
  if (typeof value === "string") return scrubText(value);
  if (depth > 8 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => scrubValue(v, null, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = scrubValue(v, k, depth + 1);
  return out;
}

/** An exception value: JSON parse errors lose it whole (they quote the input). */
export const scrubExceptionValue = (type: string | undefined, value: string) =>
  /FormatException|SyntaxError|JSON/i.test(`${type ?? ""} ${value.slice(0, 40)}`) ? "[redacted]" : scrubText(value);
