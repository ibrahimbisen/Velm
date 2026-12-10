"""What PDFium (Chrome's and Edge's reader) makes of a PDF's words: each page's text as its
text page holds it, which is what a copy or a find in Chrome reads, one JSON object per file.

    python3 -I pdf_words_pdfium.py <file.pdf> ...

Needs pypdfium2 (`python3 -m venv <dir> && <dir>/bin/pip install pypdfium2`; this was run with
pypdfium2 5.15.2, PDFium 159.0.8149). The PDFs come from the Rust tests (`VELM_PDF_WORDS_OUT`,
see `docs/embed/va.md`, How to test).
"""
import json
import sys

import pypdfium2 as pdfium

for path in sys.argv[1:]:
    document = pdfium.PdfDocument(path)
    lines = []
    for page in document:
        text = page.get_textpage().get_text_range()
        lines.extend(text.replace("\r\n", "\n").split("\n"))
    print(json.dumps({"file": path.rsplit("/", 1)[-1], "lines": lines}, ensure_ascii=False))
