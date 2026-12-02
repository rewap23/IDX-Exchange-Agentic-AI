"""Extract a reference PDF to plain text for the real-estate RAG index.

Usage:
    venv/bin/python scripts/extract_rag_source.py <input.pdf> <output.txt> [--title "Doc title"]

Output goes under skills/real-estate-rag/sources/private/ (gitignored), because the
Primer and the Trestle metadata are licensed/internal documents and this repo is public.
"""
import argparse
import re
import sys
from pathlib import Path

from pypdf import PdfReader

# Browser print headers in the Trestle export, e.g.
# "5/13/24, 11:12 AMProperty" / "Page 1 of 36https://api-trestle.corelogic.com/..."
HEADER_PATTERNS = [
    re.compile(r"^\d{1,2}/\d{1,2}/\d{2},\s*\d{1,2}:\d{2}\s*[AP]M.*$"),
    re.compile(r"^Page \d+ of \d+\s*https?://\S+$"),
    re.compile(r"^(GET|Field Type Size Description)$"),
]


def clean(text: str) -> str:
    lines = []
    for raw in text.replace("\t", " ").splitlines():
        line = re.sub(r" {2,}", " ", raw).strip()
        if any(pattern.match(line) for pattern in HEADER_PATTERNS):
            continue
        lines.append(line)
    return re.sub(r"\n{3,}", "\n\n", "\n".join(lines)).strip() + "\n"


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("pdf", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--title", default=None)
    args = parser.parse_args()

    reader = PdfReader(str(args.pdf))
    text = clean("\n\n".join(page.extract_text() or "" for page in reader.pages))
    if args.title:
        text = f"# {args.title}\n\n{text}"
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(text, encoding="utf-8")
    print(f"{args.pdf.name}: {len(reader.pages)} pages -> {args.output} ({len(text):,} chars)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
