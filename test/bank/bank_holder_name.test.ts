import { describe, expect, it } from "vitest";
import { sameHolder } from "../../src/drivers/bankHolderName.js";

/**
 * contract.json#driverBankDetails.holderName (0.18.281; the owner: another name is refused until fixed). Every word of the
 * last name and any one of the first names are among the holder's words, in any order. One test per case; made-up names.
 */
type Case = [string, string, string, string];
const check = (accepted: boolean) => (_what: string, first: string, last: string, holder: string) => expect(sameHolder(first, last, holder)).toBe(accepted);

describe("accepted", () => {
  it.each<Case>([
    ["the same name", "Anna", "Svensson", "Anna Svensson"],
    ["the middle name left out", "Anna Maria", "Svensson", "Anna Svensson"],
    ["capitals, last name first, the middle name as an initial", "Anna Maria", "Svensson", "SVENSSON ANNA M"],
    ["a hyphen, accents and the order", "Anna", "Åkesson-Öberg", "Oberg Akesson Anna"],
    ["the second first name", "Karl Erik", "Johansson", "Erik Johansson"],
    ["one half of a double first name", "Karl-Erik", "Johansson", "Karl Johansson"],
    ["a particle left out (ben)", "Mohamed", "Ben Ali", "Mohamed Ali"],
    ["a particle joined (ben)", "Mohamed", "Ben Ali", "Mohamed Benali"],
    ["one more last name at the bank", "Maria", "García", "Maria García López"],
    ["a particle left out (af)", "Ludvig", "af Klint", "Ludvig Klint"],
    ["a particle more at the bank", "Ludvig", "Klint", "Ludvig af Klint"],
    ["two particles joined", "Jan", "van der Berg", "Jan Vanderberg"],
    ["French particles joined", "Pierre", "de La Tour", "Pierre Delatour"],
    ["a name saved joined, written apart at the bank", "Jan", "Vanderberg", "Jan van der Berg"],
    ["a double first name without the hyphen", "Jean-Luc", "Moreau", "Moreau Jean Luc"],
    ["a double first name joined", "Jean-Luc", "Moreau", "Jeanluc Moreau"],
    ["ø as o", "Søren", "Østergård", "Soren Ostergard"],
    ["ł and ę", "Łukasz", "Wałęsa", "Lukasz Walesa"],
    ["ü as ue", "Jürgen", "Müller", "Juergen Mueller"],
    ["ß as ss", "Zoë", "Strauß", "Zoe Strauss"],
    ["ø as ö", "Bjørn", "Lindqvist", "Björn Lindqvist"],
    ["ø as oe", "Jørgen", "Bæk", "Joergen Baek"],
    ["more first and last names at the bank", "Anna", "Svensson", "Anna Karin Svensson Berg"],
    ["the order of a short name", "Ali", "Hassan", "Hassan Ali"],
    ["one more name at the bank", "Ali", "Hassan", "Ali Hassan Mohamed"],
    ["the driver's names among three", "Mohamed", "Ali", "Ali Mohamed Trabelsi"],
    ["a company word beside the name", "Erik", "Lind", "Lind Erik AB"],
    ["a shared account that names the driver", "Anna", "Svensson", "Erik Svensson och Anna Svensson"],
    ["last name, comma, first name", "Anna", "Svensson", "Svensson, Anna"],
    ["an apostrophe left out", "Patrick", "O’Neill", "Patrick ONeill"],
    ["another apostrophe", "Patrick", "O’Neill", "Patrick O'Neill"],
    ["brackets at the bank", "Sara", "Lind", "Sara Lind (Berg)"],
    ["the same word as first and last name", "Ali", "Ali", "Ali Ali"],
    ["shortened particles: they may be missing, and more words do not matter", "Jan", "van der Berg", "Jan v.d. Berg"],
    ["known limit: the names of two people on a shared account", "Anna", "Svensson", "Erik Svensson, Anna Lind"],
    ["both names in the same other alphabet", "أميرة", "حداد", "أميرة حداد"],
  ])("%s", check(true));
});

describe("refused", () => {
  it.each<Case>([
    ["another last name", "Anna", "Svensson", "Anna Lind"],
    ["another first name", "Anna", "Svensson", "Erik Svensson"],
    ["another spelling", "Mohamed", "Ali", "Mohammed Ali"],
    ["one of two last names", "Maria", "García López", "Maria García"],
    ["one of two last names, Swedish", "Anna", "Svensson Berg", "Anna Svensson"],
    ["an initial for the first name", "Anna", "Svensson", "A. Svensson"],
    ["initials for a double first name", "Jean-Luc", "Moreau", "JL Moreau"],
    ["another alphabet", "Amira", "Haddad", "أميرة حداد"],
    ["the first name of one and the last name of another word only", "Anna", "Svensson", "Anna Svenssonberg"],
    ["first and last name written as one word", "Anna", "Svensson", "AnnaSvensson"],
    ["an initial saved as the first name", "A", "Svensson", "A Svensson"],
    ["another way to write å", "Åsa", "Lind", "Aasa Lind"],
    ["the last name alone", "Anna", "Svensson", "Svensson"],
    ["one word for a driver whose first and last name are the same", "Ali", "Ali", "Ali Hassan"],
    ["only the particle of the last name", "Ludvig", "af Klint", "Ludvig af"],
    ["the company's name (question B: strict)", "Erik", "Lind", "Taxi Exempel AB"],
    ["no last name saved", "Anna", "", "Anna Lind"],
    ["no first name saved", "", "Svensson", "Svensson"],
    ["a last name of signs only", "Anna", "-", "Anna"],
    ["an empty holder", "Anna", "Svensson", " . "],
    ["a word in brackets in the saved name that the bank does not have", "Sara", "Lind (född Berg)", "Sara Lind"],
  ])("%s", check(false));
});

describe("a name made to be slow", () => {
  // The driver chooses the saved name and the holder's name: many equal words must not hold the server.
  const many = (word: string, n: number) => Array(n).fill(word).join(" ");
  it.each([
    ["one letter, many times", "Bo", many("a", 10), many("a", 20)],
    ["the same word, many times", "Bo", many("ann", 10), many("ann", 20)],
    ["many first names too", many("bo", 40), many("a", 10), many("a", 20)],
    ["particles, many times", "Bo", many("de la a", 3), many("de la a", 6)],
  ])("%s: refused, and quickly", (_what, first, last, holder) => {
    const started = performance.now();
    expect(sameHolder(first, last, holder)).toBe(false);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
