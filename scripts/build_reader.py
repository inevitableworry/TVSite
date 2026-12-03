"""Render a protected PDF into a private Workers KV upload for TVSite."""

import argparse
import base64
import getpass
import json
import os
from pathlib import Path
from urllib.parse import urlsplit

import pymupdf


def page_links(page):
    for link in page.get_links():
        url = link.get("uri", "")
        target = urlsplit(url)
        if target.scheme != "https" or not target.hostname:
            continue
        label = " ".join(page.get_textbox(link["from"]).split())
        yield {"url": url, "label": label or target.hostname}


def build(source, output, password):
    prefix = "reader/v1/"
    rows = []
    with pymupdf.open(source) as document:
        if document.needs_pass and not document.authenticate(password):
            raise ValueError("The password did not open the PDF.")
        if not 1 <= len(document) <= 999:
            raise ValueError("The PDF must contain 1 to 999 pages.")
        for number, page in enumerate(document, 1):
            zoom = min(2, 1600 / page.rect.width)
            raster = page.get_pixmap(matrix=pymupdf.Matrix(zoom, zoom), alpha=False)
            image = base64.b64encode(raster.tobytes("png")).decode("ascii")
            details = {"text": page.get_text(sort=True).strip(), "links": list(page_links(page))}
            rows.extend([
                {"key": f"{prefix}{number}.png", "value": image, "base64": True},
                {"key": f"{prefix}{number}.json", "value": json.dumps(details, ensure_ascii=False)},
            ])
        manifest = {"pages": len(document)}

    output.mkdir(parents=True, exist_ok=True)
    (output / "reader-pages.json").write_text(json.dumps(rows, ensure_ascii=False), encoding="utf-8")
    (output / "reader-manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    print(f"Prepared {manifest['pages']} page images and matching text and link records.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pdf", type=Path)
    parser.add_argument("output", type=Path, help="Private staging folder outside the repository")
    args = parser.parse_args()
    password = os.environ.get("TVSITE_PDF_PASSWORD") or getpass.getpass("PDF password: ")
    build(args.pdf, args.output, password)
