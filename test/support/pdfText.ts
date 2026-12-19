import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";

/** Test helper: the text of a PDF, one string per drawn piece, joined by new lines; per page and in all. */
export async function pdfText(bytes: Uint8Array): Promise<{ pages: number; text: string; pageTexts: string[] }> {
  const doc = await getDocument({ data: new Uint8Array(bytes), useSystemFonts: false, disableFontFace: true, isEvalSupported: false, verbosity: 0 }).promise;
  const pageTexts: string[] = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const content = await (await doc.getPage(n)).getTextContent();
    pageTexts.push(content.items.map((item) => ("str" in item ? item.str : "")).filter(Boolean).join("\n"));
  }
  await doc.destroy();
  return { pages: doc.numPages, text: pageTexts.join("\n"), pageTexts };
}
