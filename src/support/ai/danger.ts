/**
 * Contract 0.18.323 (contract.json#supportDesk.aiFirst.danger): words with which the AI never answers. How one line of the
 * list is read: `hota*` = a word that begins so, `*olyck*` = anywhere in a word, `kniv` = the whole word, `slog mig` =
 * these words next to each other. Capitals and accents do not count, but for a line that ends with ◆. An apostrophe may
 * be there, be a space or be missing. A false hit only means that a person answers.
 */
/** The owner has not approved the list yet. While it is empty the AI starts for nobody (parts.ts aiReady). */
export const DANGER_WORDS: readonly string[] = [];

const EXACT = "◆";
const plain = (text: string) => text.normalize("NFC").toLowerCase().replace(/[’‘ʼ`´]/g, "'").replace(/[^\p{L}\p{N}']+/gu, " ").trim();
const noAccents = (text: string) => text.normalize("NFD").replace(/\p{M}+/gu, "");

function toPattern(line: string): string {
  const words = line.trim().split(/\s+/).map((word) => {
    const [open, close] = [word.startsWith("*"), word.length > 1 && word.endsWith("*")];
    const core = plain(word).split("'").join("[' ]?");
    return core === "" ? "" : `${open ? "[\\p{L}\\p{N}]*" : ""}${core}${close ? "[\\p{L}\\p{N}]*" : ""}`;
  }).filter((w) => w !== "");
  return words.join("[ ']+");
}

function matcherOf(lines: readonly string[]): RegExp | null {
  const patterns = lines.map(toPattern).filter((p) => p !== "");
  return patterns.length === 0 ? null : new RegExp(`(?<![\\p{L}\\p{N}])(?:${patterns.join("|")})(?![\\p{L}\\p{N}])`, "u");
}

export function dangerMatcher(list: readonly string[]): (text: string) => boolean {
  const exact = matcherOf(list.filter((l) => l.endsWith(EXACT)).map((l) => l.slice(0, -EXACT.length)));
  const folded = matcherOf(list.filter((l) => !l.endsWith(EXACT)).map(noAccents));
  return (text) => {
    const said = plain(text);
    return exact?.test(said) === true || folded?.test(noAccents(said)) === true;
  };
}

/** No list covers Arabic letters, so such a text is a person's. */
export const hasArabicLetters = (text: string): boolean => /\p{Script=Arabic}/u.test(text);
