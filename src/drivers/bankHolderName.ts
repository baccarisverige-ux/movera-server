/**
 * contract.json#driverBankDetails.holderName (v0.18.281; the owner: another name than the driver's, or the company owner's,
 * is refused until it is fixed): is the account holder that person? Every word of the last name and any one of the first
 * names must be among the holder's words, in any order; more words at the bank do not matter. It finds a mistake, it is no
 * proof of who owns the account: the driver types the holder's name and no bank confirms it.
 */
const PARTICLES = new Set(["de", "van", "der", "af", "von", "ben", "el", "al", "la", "le"]);
const LETTERS: Readonly<Record<string, string>> = { "ł": "l", "ß": "ss", "æ": "ae" };
const plain = (word: string) => word.normalize("NFD").replace(/\p{M}/gu, "");
/** The ways one word may be written: ä / ö / ü / ø as a / o / u or as ae / oe / ue. */
const spellings = (word: string): string[] => [plain(word.replace(/ø/g, "o")), plain(word.replace(/ä/g, "ae").replace(/[öø]/g, "oe").replace(/ü/g, "ue"))];
/** Small letters, dots away, every other sign (hyphen, apostrophe, comma, bracket) is a space. */
const words = (name: string): string[] => name.normalize("NFC").toLowerCase().normalize("NFC").replace(/\./g, "").replace(/[łßæ]/g, (c) => LETTERS[c]!).split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);

type Holder = { word: string; at: number }[];
type Taken = ReadonlySet<number>;
/** A real name needs some dozens of tries; a name of many equal words would need billions, so there the answer is no. */
const MAX_TRIES = 500;
type Tries = { left: number };
/** Where `text` stands in the holder's words that are still free: one word, or several next to each other written apart. */
function* places(tries: Tries, holder: Holder, taken: Taken, text: string): Generator<Taken> {
  if (tries.left-- <= 0) return;
  const wanted = spellings(text);
  for (let from = 0; from < holder.length; from++) {
    let joined = "";
    const used = new Set(taken);
    for (let to = from; to < holder.length && !taken.has(to); to++) {
      joined += holder[to]!.word;
      used.add(to);
      if (spellings(joined).some((s) => wanted.includes(s))) yield new Set(used);
    }
  }
}

/** Every way the last name fits: joined to one word, or word by word with a particle left out or joined to the next word. */
function* lastNamePlaces(tries: Tries, holder: Holder, last: string[]): Generator<Taken> {
  yield* places(tries, holder, new Set(), last.join(""));
  const parts: string[][] = [];
  let before: string[] = [];
  for (const word of last) {
    if (PARTICLES.has(plain(word))) before.push(word);
    else {
      parts.push([word, ...before.map((_, i) => before.slice(i).join("") + word)]);
      before = [];
    }
  }
  // Only particles ("Ben", "El"): then they are the name itself.
  if (parts.length === 0) return;
  const next = function* (i: number, taken: Taken): Generator<Taken> {
    if (i === parts.length) return yield taken;
    for (const text of parts[i]!) for (const found of places(tries, holder, taken, text)) yield* next(i + 1, found);
  };
  yield* next(0, new Set());
}

export function sameHolder(firstName: string, lastName: string, holderName: string): boolean {
  const holder: Holder = words(holderName).map((word, at) => ({ word, at }));
  const first = words(firstName);
  const last = words(lastName);
  if (last.length === 0 || holder.length > 20 || last.length > 10) return false;
  // An initial is no first name.
  const anyFirst = [...first.filter((w) => w.length > 1), first.join("")].filter((w) => w.length > 1);
  const tries: Tries = { left: MAX_TRIES };
  for (const taken of lastNamePlaces(tries, holder, last)) {
    for (const name of anyFirst) if (!places(tries, holder, taken, name).next().done) return true;
    if (tries.left <= 0) return false;
  }
  return false;
}
