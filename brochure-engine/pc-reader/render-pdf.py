# pc-reader/render-pdf.py — a flyer PDF's pages as PNG files (PyMuPDF), for
# flyer.mjs. Run with `python -I render-pdf.py <pdf> <out dir> <width> <max pages>`:
# each page is rendered about <width> pixels wide (never past 2400 on its long
# edge) as <out dir>/pageNN.png, and the page count is printed.
import sys

import fitz  # PyMuPDF

pdf, out, width, most = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
doc = fitz.open(pdf)
count = min(doc.page_count, most)
for i in range(count):
    page = doc[i]
    rect = page.rect
    zoom = width / rect.width
    zoom = min(zoom, 2400 / max(rect.width, rect.height))
    page.get_pixmap(matrix=fitz.Matrix(zoom, zoom), alpha=False).save(f"{out}/page{i:02d}.png")
print(count)
