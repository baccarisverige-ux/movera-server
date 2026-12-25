import { describe, expect, it } from "vitest";
import { dangerMatcher, hasArabicLetters } from "../../../src/support/ai/danger.js";
import { cleanWords, withoutRideLines } from "../../../src/support/ai/sent.js";
import { wrongWithText } from "../../../src/support/ai/textChecks.js";

/** Contract 0.18.323 (contract.json#supportDesk.aiFirst.sent, checks): what leaves the server, and what may be shown. */

const RIDER_LINES = {
  sv: "Resetyp: Standard\nDatum och tid: Idag · 14:05\nFrån: Storgatan 5, Stockholm\nTill: Lillvägen 7, Solna\nPris: 93,00 kr\nBetalning: Kontant",
  fr: "Type de course : Standard\nDate et heure : Aujourd'hui · 14:05\nDe : 5 rue de Rivoli, Paris\nÀ : 7 rue du Bac, Paris\nPrix : 12,50 €\nPaiement : Espèces",
  en: "Ride type: Standard\nDate and time: Today · 14:05\nFrom: Storgatan 5, Stockholm\nTo: Lillvägen 7, Solna\nPrice: 93,00 kr\nPayment: Cash",
};
const DRIVER_LINES = {
  sv: "trp_01JABCDEF • 2026-12-24 21:14\nFrån: Storgatan 5, Stockholm\nTill: Lillvägen 7, Solna\n93,00 kr",
  fr: "trp_01JABCDEF • 2026-12-24 21:14\nDe: 5 rue de Rivoli, Paris\nÀ: 7 rue du Bac, Paris\n12,50 €",
  en: "trp_01JABCDEF • 2026-12-24 21:14\nFrom: Storgatan 5, Stockholm\nTo: Lillvägen 7, Solna\n93,00 kr",
};

describe("the ride's lines the apps write into the first message", () => {
  it.each(Object.entries(RIDER_LINES))("the rider app's six lines at the start are cut (%s)", (_l, lines) => {
    expect(withoutRideLines(`${lines}\n\nWhy this price?\nIt was lower.`)).toBe("Why this price?\nIt was lower.");
    expect(withoutRideLines(`${lines.replaceAll("\n", "\r\n")}\r\n\r\nWhy this price?`)).toBe("Why this price?");
    expect(withoutRideLines(lines)).toBe("");
  });
  it.each(Object.entries(DRIVER_LINES))("the driver app's lines at the end are cut (%s)", (_l, lines) => {
    expect(withoutRideLines(`Why this price?\n\n${lines}`)).toBe("Why this price?");
    expect(withoutRideLines(lines)).toBe("");
  });
  it("lines the person changed: the places still go", () => {
    expect(withoutRideLines("Hello\nFrån: Storgatan 5\nWhy?")).toBe("Hello\nWhy?");
  });
  it("his own words stay as he wrote them", () => {
    expect(withoutRideLines("The price was 93 kr.\n\nWhy?")).toBe("The price was 93 kr.\n\nWhy?");
  });
});

describe("his own words, before they are sent", () => {
  const hide = { places: ["Storgatan 5, Stockholm", "Lillvägen 7"], names: ["Karim", "Ek"] };
  it.each([
    ["a phone number", "Call me on +46 70 123 45 67 please", "Call me on [phone] please"],
    ["an e-mail", "I am a.b@example.test", "I am [email]"],
    ["an e-mail with the other person's name in it", "karim.ek@example.test", "[email]"],
    ["a card number", "card 4242 4242 4242 4242 was used", "card [number] was used"],
    ["a card number with lines", "4242-4242-4242-4242", "[number]"],
    ["an IBAN", "send to SE35 5000 0000 0549 1000 0003", "send to [number]"],
    ["a personal number", "I am 19900101-1234", "I am [number]"],
    ["coordinates", "I stood at 59.33261, 18.06490", "I stood at [coordinates]"],
    ["the ride's address", "I was at storgatan 5, stockholm and waited", "I was at [address] and waited"],
    ["the street alone", "from Storgatan 5 to Lillvägen 7", "from [address] to [address]"],
    ["the other person's name", "Karim was late, karim said", "[name] was late, [name] said"],
    ["a ride number", "ride trp_01JABCDEF", "ride [number]"],
  ])("%s is masked", (_n, text, sent) => expect(cleanWords(text, hide)).toBe(sent));
  it("a name inside another word, a price and a time stay", () => {
    expect(cleanWords("Ekonomi 93,00 kr 14:05 och 12 min", hide)).toBe("Ekonomi 93,00 kr 14:05 och 12 min");
  });
});

describe("the AI's text, before it is shown", () => {
  const known = "Total 93,00 kr. Booked at 81,00 kr. 12 minutes. 14:05. I paid 100 kr";
  const ok = (t: string) => wrongWithText(t, known);
  it.each([
    "This ride cost 93,00 kr. The address was changed, so the price went from 81,00 kr to 93,00 kr.",
    "Resan kostade 93 kr. Adressen ändrades och priset blev 93,00 kr.",
    "La course a coûté 93,00 kr et a duré 12 minutes.",
    "Did you wait for the car at the stop?",
  ])("shown: %s", (t) => expect(ok(t)).toBeNull());
  it.each([
    ["empty", "  ", "empty"],
    ["too long", "a ".repeat(700), "too_long"],
    ["a link", "See https://example.test/help", "link"],
    ["a link without https", "See movera.se/help", "link"],
    ["an amount nobody gave", "You will pay 95,00 kr.", "number"],
    ["an amount in words", "It cost ninety-five kronor.", "money_words"],
    ["a time nobody gave", "It ended at 15:10.", "number"],
    ["soon", "You get an answer soon.", "soon"],
    ["soon in Swedish", "Det kommer snart.", "soon"],
    ["soon in French", "Vous aurez une réponse bientôt.", "soon"],
    ["in a short time", "Det löser sig inom kort.", "soon"],
    ["as soon as possible", "We look at it as soon as possible.", "soon"],
    ["an agent", "I can pass you to an agent.", "person"],
    ["a person in Swedish", "Vill du prata med en medarbetare?", "person"],
    ["a person in French", "Voulez-vous parler à un conseiller ?", "person"],
    ["contact support", "Please contact support.", "person"],
    ["a promise of money", "You will be refunded.", "promise"],
    ["a promise in Swedish", "Vi kommer att återbetala resan.", "promise"],
    ["a promise in French", "Nous allons vous rembourser.", "promise"],
    ["compensation", "You get a compensation.", "promise"],
    ["the receipt", "You can see it on your receipt.", "receipt"],
    ["the receipt in Swedish", "Du ser det på ditt kvitto.", "receipt"],
    ["the receipt in French", "C'est sur votre reçu.", "receipt"],
    ["its own question", "Is your problem solved?", "question"],
    ["its own question in Swedish", "Är ditt problem löst?", "question"],
    ["its own question in French", "Votre problème est-il résolu ?", "question"],
    ["a mask", "Your number [phone] is right.", "mask"],
  ])("not shown: %s", (_n, t, why) => expect(ok(t)).toBe(why));
});

describe("the danger words (the list itself waits for the owner)", () => {
  const hit = dangerMatcher(["hota*", "*olyck*", "kniv", "slog mig", "våld◆", "can't breathe", "blessé*", "112", "appel* le 15"]);
  it.each(["Han hotade mig", "HOTAR", "en trafikolycka", "han hade en kniv.", "han slog  mig!", "det var våld", "I cant breathe", "I can’t breathe", "I can t breathe", "elle est blessee", "ring 112", "j'ai appelé le 15"])("found: %s", (t) => expect(hit(t)).toBe(true));
  it.each(["en knivig fråga", "vald bil", "slog upp mig", "1120 kr", "dans 15 minutes", "hej"])("not found: %s", (t) => expect(hit(t)).toBe(false));
  it("an empty list finds nothing", () => expect(dangerMatcher([])("hotad")).toBe(false));
  it("Arabic letters are seen", () => {
    expect(hasArabicLetters("مرحبا")).toBe(true);
    expect(hasArabicLetters("Bonjour")).toBe(false);
  });
});
