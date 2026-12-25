/**
 * Contract 0.18.323 (contract.json#supportDesk.aiFirst.sent): what is taken out of the person's own words before they are
 * sent. The apps write the ride's lines, both addresses among them, into the first message: the rider app (rideHelpLine*)
 * six lines before his words, the driver app (support_trip.dart) the trip's number and lines after them.
 */
const LABELS = {
  first: ["Resetyp", "Type de course", "Ride type"],
  place: ["Från", "Till", "De", "À", "From", "To"],
};
const label = (names: readonly string[]) => `(?:${names.join("|")})\\s?:\\s`;
const RIDER = new RegExp(`^${label(LABELS.first)}[^\\n]*(?:\\n[^\\n:]{1,20}:\\s[^\\n]*){5}(?=\\n|$)`, "u");
const DRIVER = /(?:^|\n\n)[A-Za-z]{2,5}_[A-Za-z0-9]+(?: • \d{4}-\d{2}-\d{2} \d{2}:\d{2})?(?:\n[^\n]*){0,3}$/u;
const PLACE_LINE = new RegExp(`^${label(LABELS.place)}[^\\n]*(?:\\n|$)`, "gmu");

export function withoutRideLines(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(RIDER, "").replace(DRIVER, "").replace(PLACE_LINE, "").trim();
}

/** What of this ride never leaves the server, wherever it stands in his words. */
export type Hidden = { places: readonly string[]; names: readonly string[] };

const literal = (s: string) => s.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
/** Whole words only, longest first, so a whole address goes before its street. */
function masked(text: string, words: readonly string[], mask: string): string {
  const found = [...new Set(words.map((w) => w.trim()).filter((w) => w.length > 1))].sort((a, b) => b.length - a.length);
  if (found.length === 0) return text;
  return text.replace(new RegExp(`(?<![\\p{L}\\p{N}])(?:${found.map(literal).join("|")})(?![\\p{L}\\p{N}])`, "giu"), mask);
}

export function cleanWords(text: string, hide: Hidden): string {
  const streets = hide.places.flatMap((p) => [p, p.split(",")[0]!]);
  // The e-mail first: a name masked inside it would leave the rest of the address.
  const noEmail = text.replace(/[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.\p{L}{2,}/giu, "[email]");
  return masked(masked(noEmail, streets, "[address]"), hide.names, "[name]")
    .replace(/\b[a-z]{2,5}_[A-Za-z0-9]{6,}\b/g, "[number]")
    .replace(/-?\d{1,3}\.\d{3,}\s*[,;\s]\s*-?\d{1,3}\.\d{3,}/g, "[coordinates]")
    .replace(/\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{2,4}){3,8}\b/gi, "[number]")
    .replace(/\+?\d(?:[\s().-]*\d){6,}/g, (n) => (/^(?:\+|0)/.test(n) ? "[phone]" : "[number]"));
}
