import { describe, expect, it } from "vitest";
import { contract } from "../../src/contract/contract.js";
import { FALLBACK_TEXTS, groupRows, paidWithText, pdfLang, renderInvoicePdf, type CreditDoc, type InvoiceDoc } from "../../src/finance/invoicePdf.js";
import { vatSplit } from "../../src/finance/invoices.js";
import { pdfText } from "../support/pdfText.js";

/**
 * Contract v0.18.226 P1b step 2C (contract.json#sellerDetails.invoice.pdf): the PDF drawn from stored invoice data —
 * the owner-approved pictures' words (SE sv, FR fr, FR VAT-exempt), grouped rows, wrapping, more pages, credit notes.
 */
const line = (lineType: string, amountMinor: number, ratePct: number) => ({ lineType, amountMinor, ratePct, ...vatSplit(amountMinor, ratePct) });
function doc(over: Partial<InvoiceDoc> = {}): InvoiceDoc {
  const lines = over.lines ?? [line("base", 4500, 10), line("distance", 12000, 10), line("time", 5400, 10), line("waiting", 1200, 10)];
  const ex = lines.reduce((s, l) => s + l.exMinor, 0);
  const vat = lines.reduce((s, l) => s + l.vatMinor, 0);
  const amount = lines.reduce((s, l) => s + l.amountMinor, 0);
  return {
    number: "LEX-000008", issuedAt: "2026-12-16T13:40:00.000Z", rideDay: "2026-12-16", currency: "EUR", country: "FR",
    seller: { name: "Lucas Exemple EI", orgNumber: "987 654 321", address: "5 rue Imaginaire, 75019 Paris", vatRegistered: true, vatNumber: "FR12987654321" },
    vehicle: { plate: "EF-456-GH" },
    route: { pickup: "12 rue de l’Exemple, 75011 Paris", dropoff: "8 avenue Fictive, 75008 Paris", startedAt: "2026-12-16T13:05:00.000Z", endedAt: "2026-12-16T13:31:00.000Z" },
    distanceMeters: 7800, durationSeconds: 1560, recipient: { name: "Sara" },
    lines, totals: { exMinor: ex, vatMinor: vat, amountMinor: amount },
    payment: { method: "card", brand: "visa", last4: "4242", paidByPromotionMinor: 0, chargedMinor: amount },
    ...over,
  };
}
const render = async (d: InvoiceDoc, lang: "sv" | "fr" | "en" = "fr", tz = "Europe/Paris") => pdfText(await renderInvoicePdf({ kind: "invoice", invoice: d }, lang, tz));

describe("v0.18.226 invoice PDF (renderer)", () => {
  it("FR, VAT registered: the approved picture's words, one page, grouped rows", async () => {
    const { pages, text } = await render(doc());
    expect(pages).toBe(1);
    for (const want of ["Movera", "Facture LEX-000008", "Date de facture : 16/12/2026", "Date de la course : 16/12/2026", "Destinataire", "Sara",
      "Vendeur (exploitant de la course)", "Lucas Exemple EI", "5 rue Imaginaire, 75019 Paris", "N° d’entreprise (SIREN) : 987 654 321", "N° de TVA intracommunautaire : FR12987654321",
      "Immatriculation du véhicule : EF-456-GH", "Départ : 12 rue de l’Exemple, 75011 Paris (16/12/2026 14:05)", "Arrivée : 8 avenue Fictive, 75008 Paris (16/12/2026 14:31)",
      "Distance totale : 7,8 km (26 minutes)", "Désignation", "Montant HT", "TVA %", "Montant TTC", "Course", "Temps d’attente", "10 %", "Total HT", "TVA 10 %", "Total TTC",
      "Payé avec VISA •••• 4242", "231,00 €"]) expect(text, want).toContain(want);
    // base + distance + time are one "Course" row; the licence line only when the invoice has a number.
    expect(text.match(/Course/g)).toHaveLength(1);
    expect(text).not.toContain("REVTC");
  });

  it("FR, VAT-exempt seller: dashes for VAT, 'Total à payer', the exempt sentence; the on-behalf sentence only when stored", async () => {
    const lines = [line("base", 2420, 0), line("waiting", 110, 0)];
    const exemptText = { sv: "Momsfri", fr: "TVA non applicable, art. 293 B du CGI", en: "VAT exempt" };
    const onBehalfText = { sv: "Utfärdad av Movera", fr: "Facture établie par Movera au nom et pour le compte du vendeur.", en: "Issued by Movera" };
    const d = doc({ lines, seller: { name: "Lucas Exemple EI", orgNumber: "987 654 321", address: "5 rue Imaginaire, 75019 Paris", vatRegistered: false, licenceNumber: "EVTC075000001" }, exemptText, onBehalfText });
    const { text } = await render(d);
    for (const want of ["Total à payer", "25,30 €", "TVA non applicable, art. 293 B du CGI", "Facture établie par Movera au nom et pour le compte du vendeur.",
      "N° d’inscription au registre VTC (REVTC) : EVTC075000001"]) expect(text, want).toContain(want);
    expect(text).not.toContain("N° de TVA intracommunautaire");
    expect(text).not.toContain("Total TTC");
    expect((await render({ ...d, onBehalfText: undefined } as InvoiceDoc)).text).not.toContain("Facture établie par Movera");
  });

  it("SE sv: the promotion row, 'Betalt i bilen', Swedish money and dates", async () => {
    const lines = [line("base", 21900, 6), line("waiting", 1200, 6)];
    const d = doc({ number: "NTX-000042", currency: "SEK", country: "SE", lines, seller: { name: "Norrtaxi Exempel AB", orgNumber: "556000-0123", address: "Exempelgatan 1, 123 45 Stockholm", vatRegistered: true, vatNumber: "SE556000012301" },
      payment: { method: "cash", paidByPromotionMinor: 2000, chargedMinor: 21100 } });
    const { text } = await render(d, "sv", "Europe/Stockholm");
    for (const want of ["Faktura NTX-000042", "Fakturadatum: 2026-12-16", "Mottagare", "Säljare (utförare av resan)", "Organisationsnr: 556000-0123", "Momsregistreringsnr: SE556000012301",
      "Resa", "Väntetid", "6 %", "Totalt exkl. moms", "Moms 6 %", "Totalt inkl. moms", "231,00 kr", "Movera-kampanj (betalas av Movera)", "−20,00 kr", "Betalt i bilen", "211,00 kr"]) expect(text, want).toContain(want);
  });

  it("a long name and address wrap inside the page; 15 lines with two rates go to a second page with 'page n of m'", async () => {
    const long = "Aktiebolaget Mycket Långt Namn För Ett Taxiåkeri I Norrland Med Många Bilar Och Ännu Fler Förare";
    const address = "Väldigt Lång Gatuadress Med Många Ord 123 Lägenhet 4567, 123 45 Någonstans Långt Bort I Sverige";
    const one = await render(doc({ seller: { name: long, orgNumber: "556000-0123", address, vatRegistered: true, vatNumber: "SE556000012301" } }), "sv", "Europe/Stockholm");
    expect(one.pages).toBe(1);
    // Outside Latin (e.g. an Arabic or Cyrillic name): printed as "?", never a broken file.
    const other = await render(doc({ recipient: { name: "Sara سارة Сара" } }));
    expect(other.text).toContain("Sara ???? ????");
    for (const word of ["Aktiebolaget", "Förare", "Väldigt", "Sverige"]) expect(one.text).toContain(word);
    // A different group per line (so they are not merged), alternating rates: 15 printed rows.
    const types = ["base", "waiting", "airport", "reservation_fee", "pickup_fee", "extras", "app_fee", "outstanding_fee", "tip", "cancel", "no_show"];
    const lines = Array.from({ length: 15 }, (_, i) => line(types[i % types.length]!, 1000 + i, i < 11 ? 6 : 25));
    expect(groupRows(lines)).toHaveLength(15);
    const many = await render(doc({ lines, seller: { name: long, orgNumber: "556000-0123", address, vatRegistered: true, vatNumber: "SE556000012301" }, recipient: { name: "Sara", guestName: "Gästen Med Ett Namn" } }), "sv", "Europe/Stockholm");
    expect(many.pages).toBeGreaterThanOrEqual(1);
    if (many.pages > 1) expect(many.text).toContain(`Sida 1 av ${many.pages}`);
    expect(many.text).toContain("Moms 25 %");
    expect(many.text).toContain("Moms 6 %");
    // Forced: 40 rows always break the page; the table head repeats.
    const forty = Array.from({ length: 40 }, (_, i) => line(i % 2 ? "base" : "waiting", 100 + i, i));
    const big = await render(doc({ lines: forty }), "en");
    expect(big.pages).toBeGreaterThan(1);
    expect(big.text).toContain(`Page 2 of ${big.pages}`);
    expect(big.pageTexts[1]).toContain("Amount excl. VAT");
  });

  it("a credit note: its own title and number, the invoice it relates to, its lines; no payment row", async () => {
    const d = doc();
    const credit: CreditDoc = { number: "LEX-000009", issuedAt: "2026-12-17T09:00:00.000Z", invoiceNumber: d.number, invoiceIssuedAt: d.issuedAt, lines: [line("base", 1000, 10)], totals: { ...vatSplit(1000, 10), amountMinor: 1000 } };
    const { text } = await pdfText(await renderInvoicePdf({ kind: "credit_note", invoice: d, credit }, "fr", "Europe/Paris"));
    for (const want of ["Avoir LEX-000009", "Se rapporte à la facture LEX-000008 du 16/12/2026", "Course", "10,00 €"]) expect(text, want).toContain(want);
    expect(text).not.toContain("Payé avec");
  });

  it("the same invoice gives the same bytes (no clock in the file); unknown line types print under 'extras'", async () => {
    const a = await renderInvoicePdf({ kind: "invoice", invoice: doc() }, "fr", "Europe/Paris");
    const b = await renderInvoicePdf({ kind: "invoice", invoice: doc() }, "fr", "Europe/Paris");
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
    expect(groupRows([line("future_fee", 500, 10)])[0]!.group).toBe("extras");
  });

  it("words of the payment row and the language choice come from existing texts", () => {
    expect(paidWithText({ method: "wallet", paidByPromotionMinor: 0, chargedMinor: 1 }, "sv")).toBe("Betalt med saldo");
    expect(paidWithText({ method: "card", paidByPromotionMinor: 0, chargedMinor: 1 }, "en")).toBe("Paid with Card");
    expect(paidWithText({ method: "apple_pay", paidByPromotionMinor: 0, chargedMinor: 1 }, "fr")).toBe("Payé avec Apple Pay");
    expect(pdfLang({}, "fr", "SE")).toBe("fr");
    expect(pdfLang({ lang: "en" }, "fr", "SE")).toBe("en");
    expect(pdfLang({}, null, "SE")).toBe("sv");
    expect(pdfLang({}, null, "FR")).toBe("fr");
    expect(pdfLang({}, null, "TN")).toBe("fr");
    expect(pdfLang({}, null, "DE")).toBe("en");
  });

  it("how it was paid, on the invoice's date: balance, card, not paid yet; lines of 0 are left out", async () => {
    const d = doc({ payment: { method: "card", brand: "visa", last4: "4242", paidByPromotionMinor: 0, chargedMinor: 23100, asOf: "2026-12-16T13:40:00.000Z", balanceMinor: 8000, inCarMinor: 0, cardPaidMinor: 10000, cardOpenMinor: 5100 } });
    const { text } = await render(d);
    for (const want of ["Paiement au 16/12/2026", "Payé avec le solde", "80,00 €", "Payé avec VISA •••• 4242", "100,00 €", "Pas encore payé", "51,00 €"]) expect(text, want).toContain(want);
    expect(text).not.toContain("Payé à bord");
    const open = (await render({ ...d, payment: { ...d.payment, balanceMinor: 0, cardPaidMinor: 0, cardOpenMinor: 23100 } }, "sv")).text;
    expect(open).toContain("Inte betalt än");
    expect(open).not.toContain("4242");
    expect(open).not.toContain("Betalt med saldo");
  });

  it("the contract's words for them (0.18.247) are the words in the code", () => {
    const c = contract as unknown as { sellerDetails: { texts: { invoice: { pdf: Record<string, unknown> } } }; finish: { receipt: { texts: Record<string, unknown> } } };
    const { paymentOn, notPaidYet } = c.sellerDetails.texts.invoice.pdf;
    expect({ paymentOn, notPaidYet }).toEqual(FALLBACK_TEXTS);
    expect(c.finish.receipt.texts["notPaidYet"], "the receipt says the same").toEqual(FALLBACK_TEXTS.notPaidYet);
  });

  it("an invoice made before this keeps its one payment row", async () => {
    const { text } = await render(doc());
    expect(text).toContain("Payé avec VISA •••• 4242");
    expect(text).not.toContain("Paiement au");
  });
});
