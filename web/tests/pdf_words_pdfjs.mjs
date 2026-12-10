// What pdf.js (Firefox's reader) makes of a PDF's words: its text content, item by item, and
// the page text its find bar searches (items joined, a line break at each end of line).
//   PDFJS=<pdfjs-dist>/legacy/build node pdf_words_pdfjs.mjs <file.pdf> [word ...]
// with ITEMS=1 to print each text item too. Velm does not depend on pdf.js: point PDFJS at any
// installed pdfjs-dist (this was run with 6.4.299). The PDFs come from the Rust tests
// (`VELM_PDF_WORDS_OUT`, see `docs/embed/va.md`, How to test).
import { readFileSync } from "node:fs";
import path from "node:path";
if (!process.env.PDFJS) {
  console.error("set PDFJS to a pdfjs-dist legacy/build folder (the one holding pdf.mjs)");
  process.exit(2);
}
const root = path.resolve(process.env.PDFJS) + "/";
const pdfjs = await import(root + "pdf.mjs");
pdfjs.GlobalWorkerOptions.workerSrc = root + "pdf.worker.mjs";
const [file, ...words] = process.argv.slice(2);
const doc = await pdfjs.getDocument({ data: new Uint8Array(readFileSync(file)), verbosity: 0 }).promise;
const pages = [];
for (let n = 1; n <= doc.numPages; n++) {
  const page = await doc.getPage(n);
  const content = await page.getTextContent();
  const items = content.items.filter((item) => "str" in item);
  if (process.env.ITEMS) {
    for (const item of items) {
      console.log(JSON.stringify({ str: item.str, dir: item.dir, eol: item.hasEOL, x: +item.transform[4].toFixed(2), y: +item.transform[5].toFixed(2), w: +item.width.toFixed(2) }));
    }
  }
  pages.push(items.map((item) => item.str + (item.hasEOL ? "\n" : "")).join(""));
}
const text = pages.join("\n");
console.log(JSON.stringify(text.split("\n"), null, 1));
for (const word of words) {
  console.log(JSON.stringify(word), text.normalize("NFC").includes(word.normalize("NFC")) ? "found" : "NOT FOUND");
}
