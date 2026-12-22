import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import fontkit from "@pdf-lib/fontkit";
import { PDFDocument, rgb, type PDFFont, type PDFPage } from "pdf-lib";
import { contract } from "../contract/contract.js";
import { pickNoticeLanguage } from "../notifications/noticeLanguage.js";

/**
 * v0.18.226 P1b step 2C (contract.json#sellerDetails.invoice.pdf): the ride invoice and its credit notes as A4 PDFs,
 * drawn from the stored invoice data at each request and never stored. Layout = the owner-approved pictures
 * (invoice-se-sv-no-footer, invoice-fr-fr, invoice-fr-fr-exempt): 794 px wide pictures, drawn here at 0.75 pt per px.
 * The Inter font files (SIL OFL 1.1, data/fonts/inter/OFL.txt) are read once when this module loads; rendering
 * itself reads no file and calls no network.
 */
export type PdfLang = "sv" | "fr" | "en";
type Text3 = Record<PdfLang, string>;
type Line = { lineType: string; amountMinor: number; ratePct: number; exMinor: number; vatMinor: number };
type Totals = { exMinor: number; vatMinor: number; amountMinor: number; byRate?: Array<{ ratePct: number; exMinor: number; vatMinor: number }> };
export type InvoiceDoc = {
  number: string; issuedAt: string; rideDay: string; currency: string; country: string;
  seller: { name: string; orgNumber: string; address: string; vatRegistered: boolean; vatNumber?: string; licenceNumber?: string };
  vehicle?: { plate: string }; route: { pickup?: string; dropoff?: string; startedAt?: string; endedAt: string };
  distanceMeters?: number; durationSeconds?: number; recipient: { name?: string; guestName?: string };
  lines: Line[]; totals: Totals; payment: { method: string; brand?: string; last4?: string; paidByPromotionMinor: number; chargedMinor: number; asOf?: string; balanceMinor?: number; inCarMinor?: number; cardPaidMinor?: number; cardOpenMinor?: number };
  exemptText?: Text3; onBehalfText?: Text3;
};
export type CreditDoc = { number: string; issuedAt: string; invoiceNumber: string; invoiceIssuedAt: string; lines: Line[]; totals: { exMinor: number; vatMinor: number; amountMinor: number } };

type Contract = {
  sellerDetails: { invoice: { pdf: { groups: Record<string, string[]> } }; texts: { invoice: Record<string, Text3> & { pdf: Record<string, Text3> & { groups: Record<string, Text3> } } } };
  finish: { receipt: { texts: Record<string, Text3> }; paymentMethods: { texts: Record<string, Text3> } };
};
const C = contract as unknown as Contract;
const T = C.sellerDetails.texts.invoice;
const P = T.pdf;
const GROUP_OF = new Map(Object.entries(C.sellerDetails.invoice.pdf.groups).flatMap(([g, types]) => types.map((t) => [t, g] as const)));

const FONT_DIR = resolve(process.env["INVOICE_FONTS_DIR"] ?? join(process.cwd(), "data", "fonts", "inter"));
const FONT_BYTES = Object.fromEntries((["Regular", "SemiBold", "Bold", "ExtraBold"] as const).map((w) => [w, readFileSync(join(FONT_DIR, `Inter-${w}.ttf`))])) as Record<"Regular" | "SemiBold" | "Bold" | "ExtraBold", Buffer>;

const PX = 0.75;
const A4: [number, number] = [595.28, 841.89];
const MARGIN = 64 * PX;
const RIGHT = A4[0] - MARGIN;
const WIDTH = RIGHT - MARGIN;
const BOTTOM = 96 * PX;
const BLACK = rgb(0, 0, 0);
const GREY = rgb(0x6e / 255, 0x6e / 255, 0x6e / 255);
const RULE = rgb(0xe5 / 255, 0xe5 / 255, 0xe5 / 255);
const GREEN = rgb(0x1e / 255, 0x8e / 255, 0x3e / 255);
const SIZE = { body: 13 * PX, label: 12 * PX, logo: 40 * PX, number: 17 * PX, th: 12.5 * PX, big: 14.5 * PX, foot: 11 * PX };
const LEAD = 1.5;

export const fill = (text: string, values: Record<string, string | number>) => text.replace(/\{(\w+)\}/g, (_, k: string) => String(values[k] ?? `{${k}}`));

function money(minor: number, currency: string, lang: PdfLang): string {
  const locale = lang === "sv" ? "sv-SE" : lang === "fr" ? "fr-FR" : "en-GB";
  return new Intl.NumberFormat(locale, { style: "currency", currency, minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(minor / 100).replace(/[\u202f\u00a0]/g, " ").replace("-", "\u2212");
}
function day(iso: string, lang: PdfLang, timeZone: string): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(iso)).map((p) => [p.type, p.value]));
  return lang === "fr" ? `${parts["day"]}/${parts["month"]}/${parts["year"]}` : `${parts["year"]}-${parts["month"]}-${parts["day"]}`;
}
const plainDay = (isoDay: string, lang: PdfLang) => (lang === "fr" ? isoDay.split("-").reverse().join("/") : isoDay);
function time(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(iso));
}
const pct = (p: number, lang: PdfLang) => (lang === "en" ? String(p) : String(p).replace(".", ","));
const km = (m: number, lang: PdfLang) => `${(m / 1000).toFixed(1).replace(".", lang === "en" ? "." : ",")} km`;

/** The printed rows: lines of the same group and the same VAT % add up (presentation only; groupsNote). */
export function groupRows(lines: readonly Line[]): Array<{ group: string; ratePct: number; exMinor: number; vatMinor: number; amountMinor: number }> {
  const rows = new Map<string, { group: string; ratePct: number; exMinor: number; vatMinor: number; amountMinor: number }>();
  for (const l of lines) {
    const group = GROUP_OF.get(l.lineType) ?? "extras";
    const key = `${group}|${l.ratePct}`;
    const row = rows.get(key) ?? { group, ratePct: l.ratePct, exMinor: 0, vatMinor: 0, amountMinor: 0 };
    row.exMinor += l.exMinor; row.vatMinor += l.vatMinor; row.amountMinor += l.amountMinor;
    rows.set(key, row);
  }
  return [...rows.values()];
}

/** sellerDetails.invoice.pdf.paidWith: the payment row's words from the existing method texts. */
export function paidWithText(payment: InvoiceDoc["payment"], lang: PdfLang): string {
  const rt = C.finish.receipt.texts;
  const mt = C.finish.paymentMethods.texts;
  if (payment.method === "cash") return rt["paidInCar"]![lang];
  if (payment.method === "wallet") return rt["paidWallet"]![lang];
  const named = (mt[payment.method] ?? mt["card"]!)[lang];
  const digits = payment.brand && payment.last4 ? `${payment.brand.toUpperCase()} •••• ${payment.last4}` : undefined;
  // P1 step 8(b) B2: a card shows "VISA •••• 4242"; Apple Pay / Google Pay show "Apple Pay · VISA •••• 4242" (old rows: the name).
  const method = digits ? (payment.method === "card" ? digits : `${named} · ${digits}`) : named;
  return fill(P["paidWith"]![lang], { method });
}

/** Contract 0.18.247 texts (texts.invoice.pdf), and the same words in the code; a test keeps the two equal. */
export const FALLBACK_TEXTS: { paymentOn: Text3; notPaidYet: Text3 } = {
  paymentOn: { sv: "Betalning per {date}", fr: "Paiement au {date}", en: "Payment on {date}" },
  notPaidYet: { sv: "Inte betalt än", fr: "Pas encore payé", en: "Not paid yet" },
};
const PAYMENT_ON: Text3 = P["paymentOn"] ?? FALLBACK_TEXTS.paymentOn;
const NOT_PAID_YET: Text3 = P["notPaidYet"] ?? FALLBACK_TEXTS.notPaidYet;

/** The payment rows as they were when the invoice was made; null = an invoice made before that was kept (one row, as then). */
export function paymentRows(payment: InvoiceDoc["payment"], lang: PdfLang): Array<{ text: string; minor: number }> | null {
  if (!payment.asOf) return null;
  const rows = [
    { text: paidWithText({ ...payment, method: "wallet" }, lang), minor: payment.balanceMinor ?? 0 },
    { text: paidWithText({ ...payment, method: "cash" }, lang), minor: payment.inCarMinor ?? 0 },
    { text: paidWithText(payment, lang), minor: payment.cardPaidMinor ?? 0 },
    { text: NOT_PAID_YET[lang], minor: payment.cardOpenMinor ?? 0 },
  ];
  return rows.filter((r) => r.minor > 0);
}

const CHARSETS = new WeakMap<PDFFont, Set<number>>();
/** A character the font has no glyph for (outside Latin, see data/fonts/inter/README.md) is printed as "?". */
export function printable(text: string, font: PDFFont): string {
  let set = CHARSETS.get(font);
  if (!set) CHARSETS.set(font, (set = new Set(font.getCharacterSet())));
  let out = "";
  for (const ch of text.normalize("NFC")) out += set.has(ch.codePointAt(0)!) ? ch : ch === "\n" || ch === "\t" ? " " : "?";
  return out;
}

class Writer {
  page!: PDFPage;
  y = 0;
  pages: PDFPage[] = [];
  constructor(readonly doc: PDFDocument, readonly f: { regular: PDFFont; semi: PDFFont; bold: PDFFont; extra: PDFFont }) {}
  newPage() {
    this.page = this.doc.addPage(A4);
    this.pages.push(this.page);
    this.y = A4[1] - MARGIN;
  }
  width = (text: string, size: number, font = this.f.regular) => font.widthOfTextAtSize(printable(text, font), size);
  /** Draws at x (left, or right edge when align right) on the current baseline. */
  text(text: string, x: number, size: number, opts: { font?: PDFFont; color?: ReturnType<typeof rgb>; align?: "left" | "right" } = {}) {
    const font = opts.font ?? this.f.regular;
    const at = opts.align === "right" ? x - this.width(text, size, font) : x;
    this.page.drawText(printable(text, font), { x: at, y: this.y, size, font, color: opts.color ?? BLACK });
  }
  wrap(text: string, size: number, max: number, font = this.f.regular): string[] {
    const out: string[] = [];
    let line = "";
    for (const word of text.split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word;
      if (this.width(next, size, font) <= max) { line = next; continue; }
      if (line) out.push(line);
      // A single word longer than the column is cut by characters.
      let rest = word;
      while (this.width(rest, size, font) > max) {
        let n = rest.length;
        while (n > 1 && this.width(rest.slice(0, n), size, font) > max) n--;
        out.push(rest.slice(0, n));
        rest = rest.slice(n);
      }
      line = rest;
    }
    if (line) out.push(line);
    return out.length ? out : [""];
  }
  down(size: number) { this.y -= size * LEAD; }
  rule(y: number, thickness: number, color = RULE, from = MARGIN, to = RIGHT) {
    this.page.drawLine({ start: { x: from, y }, end: { x: to, y }, thickness, color });
  }
  room(needed: number): boolean { return this.y - needed >= BOTTOM; }
}

type Render = { kind: "invoice"; invoice: InvoiceDoc } | { kind: "credit_note"; invoice: InvoiceDoc; credit: CreditDoc };

/** The PDF bytes of an invoice or a credit note (sellerDetails.invoice.pdf.layout). */
export async function renderInvoicePdf(input: Render, lang: PdfLang, timeZone: string): Promise<Uint8Array> {
  const inv = input.invoice;
  const isCredit = input.kind === "credit_note";
  const head = isCredit ? input.credit : inv;
  const lines = isCredit ? input.credit.lines : inv.lines;
  const cur = inv.currency;
  const m = (minor: number) => money(minor, cur, lang);
  // "Label: value"; French puts a space before the colon (the approved FR pictures).
  const lab = (key: string) => `${P[key]![lang]}${lang === "fr" ? " : " : ": "}`;
  const doc = await PDFDocument.create({ updateMetadata: false });
  doc.registerFontkit(fontkit);
  // The files are already reduced to Latin (data/fonts/inter/README.md): embedded whole, pdf-lib's subsetter drops Inter 4 glyphs.
  const embed = (bytes: Buffer) => doc.embedFont(bytes, { subset: false });
  const w = new Writer(doc, { regular: await embed(FONT_BYTES.Regular), semi: await embed(FONT_BYTES.SemiBold), bold: await embed(FONT_BYTES.Bold), extra: await embed(FONT_BYTES.ExtraBold) });
  const title = isCredit ? T["creditNote"]![lang] : T["title"]![lang];
  // Fixed metadata: the same invoice gives the same bytes (no clock, no producer version).
  doc.setTitle(`${title} ${head.number}`);
  doc.setProducer("Movera");
  doc.setCreator("Movera");
  doc.setCreationDate(new Date(head.issuedAt));
  doc.setModificationDate(new Date(head.issuedAt));
  w.newPage();

  // Top: word mark left; title + number, dates right.
  const top = w.y - SIZE.logo * 0.8;
  w.y = top;
  w.text("Movera", MARGIN, SIZE.logo, { font: w.f.extra });
  w.y = A4[1] - MARGIN - SIZE.number;
  w.text(`${title} ${head.number}`, RIGHT, SIZE.number, { font: w.f.bold, align: "right" });
  w.down(SIZE.number);
  w.text(`${lab("invoiceDate")}${day(head.issuedAt, lang, timeZone)}`, RIGHT, SIZE.body, { align: "right" });
  w.down(SIZE.body);
  w.text(`${lab("rideDate")}${plainDay(inv.rideDay, lang)}`, RIGHT, SIZE.body, { align: "right" });
  if (isCredit) {
    w.down(SIZE.body);
    w.text(fill(P["creditFor"]![lang], { number: input.credit.invoiceNumber, date: day(input.credit.invoiceIssuedAt, lang, timeZone) }), RIGHT, SIZE.body, { align: "right" });
  }
  w.y = Math.min(w.y, top) - 44 * PX - SIZE.label;

  // Recipient (left) and seller (right).
  const startY = w.y;
  w.text(P["recipient"]![lang], MARGIN, SIZE.label, { color: GREY });
  w.down(SIZE.label);
  for (const name of [inv.recipient.name, inv.recipient.guestName].filter((x): x is string => !!x)) {
    for (const part of w.wrap(name, SIZE.body, WIDTH * 0.4, w.f.semi)) { w.text(part, MARGIN, SIZE.body, { font: w.f.semi }); w.down(SIZE.body); }
  }
  const leftEnd = w.y;
  w.y = startY;
  const col = WIDTH * 0.62;
  const sellerLines: Array<[string, PDFFont | undefined]> = [
    [inv.seller.name, w.f.semi],
    [inv.seller.address, undefined],
    [`${lab("orgNumber")}${inv.seller.orgNumber}`, undefined],
    ...(inv.seller.vatRegistered && inv.seller.vatNumber ? [[`${lab("vatNumber")}${inv.seller.vatNumber}`, undefined] as [string, undefined]] : []),
    ...(inv.seller.licenceNumber ? [[`${lab("licenceNumber")}${inv.seller.licenceNumber}`, undefined] as [string, undefined]] : []),
    ...(inv.vehicle?.plate ? [[`${lab("plate")}${inv.vehicle.plate}`, undefined] as [string, undefined]] : []),
  ];
  w.text(P["seller"]![lang], RIGHT, SIZE.label, { color: GREY, align: "right" });
  w.down(SIZE.label);
  for (const [text, font] of sellerLines) {
    for (const part of w.wrap(text, SIZE.body, col, font)) { w.text(part, RIGHT, SIZE.body, { align: "right", ...(font ? { font } : {}) }); w.down(SIZE.body); }
  }
  w.y = Math.min(w.y, leftEnd) - 44 * PX + SIZE.body * LEAD;

  // The route.
  const when = (iso?: string) => (iso ? ` (${day(iso, lang, timeZone)} ${time(iso, timeZone)})` : "");
  const routeLines = [
    ...(inv.route.pickup ? [`${lab("start")}${inv.route.pickup}${when(inv.route.startedAt)}`] : []),
    ...(inv.route.dropoff ? [`${lab("end")}${inv.route.dropoff}${when(inv.route.endedAt)}`] : []),
    ...(inv.distanceMeters !== undefined ? [`${lab("distance")}${km(inv.distanceMeters, lang)}${inv.durationSeconds !== undefined ? ` (${fill(P["minutes"]![lang], { n: Math.round(inv.durationSeconds / 60) })})` : ""}`] : []),
  ];
  for (const text of routeLines) for (const part of w.wrap(text, SIZE.body, WIDTH)) { w.text(part, MARGIN, SIZE.body); w.down(SIZE.body); }

  // The table.
  const cols = { ex: RIGHT - 230, pct: RIGHT - 120, total: RIGHT - 9 };
  const exempt = !inv.seller.vatRegistered;
  const tableHead = () => {
    w.y -= 40 * PX - SIZE.th;
    w.text(P["item"]![lang], MARGIN + 9, SIZE.th, { font: w.f.semi });
    w.text(P["amountExVat"]![lang], cols.ex, SIZE.th, { font: w.f.semi, align: "right" });
    w.text(P["vatPct"]![lang], cols.pct, SIZE.th, { font: w.f.semi, align: "right" });
    w.text(P["lineTotal"]![lang], cols.total, SIZE.th, { font: w.f.semi, align: "right" });
    w.rule(w.y - 9 * PX, 1.1, BLACK);
    w.y -= 9 * PX;
  };
  tableHead();
  const rowH = SIZE.body + 26 * PX;
  for (const row of groupRows(lines)) {
    if (!w.room(rowH)) { w.newPage(); tableHead(); }
    w.y -= rowH;
    const yRow = w.y;
    w.y = yRow + 13 * PX;
    w.text(P["groups"]![row.group]?.[lang] ?? row.group, MARGIN + 9, SIZE.body);
    w.text(m(row.exMinor), cols.ex, SIZE.body, { align: "right" });
    w.text(exempt ? "—" : `${pct(row.ratePct, lang)} %`, cols.pct, SIZE.body, { align: "right" });
    w.text(m(row.amountMinor), cols.total, SIZE.body, { align: "right", font: w.f.bold });
    w.y = yRow;
    w.rule(w.y, 0.75);
  }

  // The totals.
  const totals = isCredit ? input.credit.totals : inv.totals;
  const byRate = isCredit ? ratesOf(lines) : inv.totals.byRate ?? ratesOf(lines);
  const tLeft = RIGHT - 340 * PX + 9;
  const tRows: Array<[string, string, boolean]> = [
    [P["totalExVat"]![lang], m(totals.exMinor), false],
    ...(exempt ? [[P["vat"]![lang], "—", false] as [string, string, boolean]] : byRate.filter((r) => r.ratePct > 0).map((r) => [fill(P["vatAt"]![lang], { pct: pct(r.ratePct, lang) }), m(r.vatMinor), false] as [string, string, boolean])),
    [exempt ? P["totalDue"]![lang] : P["totalIncVat"]![lang], m(totals.amountMinor), true],
  ];
  if (!w.room(22 * PX + tRows.length * SIZE.body * LEAD + 60)) w.newPage();
  w.y -= 22 * PX;
  for (const [label, value, big] of tRows) {
    const size = big ? SIZE.big : SIZE.body;
    if (big) { w.rule(w.y - 4, 1.1, BLACK, tLeft - 9, RIGHT); w.y -= 9 * PX + 4; }
    w.y -= size;
    w.text(label, tLeft, size, big ? { font: w.f.bold } : {});
    w.text(value, RIGHT - 9, size, big ? { font: w.f.bold, align: "right" } : { align: "right" });
    w.y -= size * (LEAD - 1) + 3;
  }

  // Under the totals (invoice only): the Movera promotion and the payment row.
  if (!isCredit) {
    w.y -= 22 * PX - SIZE.body * (LEAD - 1);
    if (inv.payment.paidByPromotionMinor > 0) {
      w.y -= SIZE.body;
      w.text(P["promotion"]![lang], tLeft, SIZE.body, { color: GREEN });
      w.text(m(-inv.payment.paidByPromotionMinor), RIGHT - 9, SIZE.body, { align: "right", color: GREEN });
      w.y -= SIZE.body * (LEAD - 1) + 3;
    }
    const rows = paymentRows(inv.payment, lang);
    if (rows && rows.length > 0) {
      w.y -= SIZE.body;
      w.text(fill(PAYMENT_ON[lang], { date: day(inv.payment.asOf!, lang, timeZone) }), RIGHT - 9, SIZE.body, { align: "right", color: GREY });
      w.y -= SIZE.body * (LEAD - 1) + 3;
    }
    for (const r of rows ?? [{ text: paidWithText(inv.payment, lang), minor: inv.payment.chargedMinor }]) {
      if (rows && !w.room(SIZE.body * LEAD)) w.newPage();
      w.y -= SIZE.body;
      w.text(r.text, RIGHT - 9 - w.width(m(r.minor), SIZE.body, w.f.semi) - 10, SIZE.body, { font: w.f.semi, align: "right" });
      w.text(m(r.minor), RIGHT - 9, SIZE.body, { font: w.f.semi, align: "right" });
      w.y -= SIZE.body * (LEAD - 1);
    }
  }

  // The exempt sentence in the body; the on-behalf sentence at the foot of the last page.
  if (exempt && inv.exemptText) {
    w.y -= 22 * PX;
    for (const part of w.wrap(inv.exemptText[lang], SIZE.body, WIDTH)) {
      if (!w.room(SIZE.body * LEAD)) w.newPage();
      w.y -= SIZE.body;
      w.text(part, MARGIN, SIZE.body);
      w.y -= SIZE.body * (LEAD - 1);
    }
  }
  const footer = inv.onBehalfText?.[lang];
  if (footer) {
    const parts = w.wrap(footer, SIZE.foot, WIDTH);
    const footTop = 56 * PX + parts.length * SIZE.foot * LEAD + 12 * PX;
    if (w.y < footTop + 10) w.newPage();
    w.rule(footTop, 0.75);
    w.y = footTop - 12 * PX;
    for (const part of parts) { w.y -= SIZE.foot; w.text(part, MARGIN, SIZE.foot, { color: GREY }); w.y -= SIZE.foot * (LEAD - 1); }
  }
  if (w.pages.length > 1) {
    w.pages.forEach((page, i) => {
      w.page = page;
      w.y = 30 * PX;
      w.text(fill(P["page"]![lang], { n: i + 1, m: w.pages.length }), RIGHT, SIZE.foot, { color: GREY, align: "right" });
    });
  }
  return doc.save({ useObjectStreams: true });
}

function ratesOf(lines: readonly Line[]) {
  const by = new Map<number, { ratePct: number; exMinor: number; vatMinor: number }>();
  for (const l of lines) {
    const r = by.get(l.ratePct) ?? { ratePct: l.ratePct, exMinor: 0, vatMinor: 0 };
    r.exMinor += l.exMinor; r.vatMinor += l.vatMinor;
    by.set(l.ratePct, r);
  }
  return [...by.values()].sort((a, b) => b.ratePct - a.ratePct);
}

/** The PDF language: ?lang, else the rider's app language (rider route), else the country's (§87 rule), else en. */
export function pdfLang(query: unknown, preferred: string | null | undefined, country: string): PdfLang {
  const asked = (query as { lang?: unknown } | null)?.lang;
  return asked === "sv" || asked === "fr" || asked === "en" ? asked : pickNoticeLanguage(preferred, country);
}
