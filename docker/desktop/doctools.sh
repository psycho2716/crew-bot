#!/bin/bash
# Installs the document toolkit Bots use for Word, Excel, PowerPoint, PDF and scanned files, plus the
# teammates-doc helper (exact in-place edits, XML diff, render to images, visual compare).
# Used by the Docker image build and, on first use, on computers that predate it (see server/src/doctools.ts).
# Usage: doctools.sh <version> [path to teammates-doc.py]
set -euo pipefail
VERSION="${1:?usage: doctools.sh <version> [teammates-doc.py]}"
HELPER="${2:-$(dirname "$0")/teammates-doc.py}"
export DEBIAN_FRONTEND=noninteractive

if [ "$(cat /opt/doctools/VERSION 2>/dev/null || true)" = "$VERSION" ] && command -v teammates-doc >/dev/null; then
  echo "document tools $VERSION already installed"; exit 0
fi
command -v apt-get >/dev/null || { echo "This computer has no apt-get; can't install the document tools." >&2; exit 1; }
[ -f "$HELPER" ] || { echo "Missing $HELPER" >&2; exit 1; }

# Office suite (headless conversion and print preview), PDF and OCR tools, and fonts metric-compatible with
# Calibri, Cambria, Arial, Times New Roman and Courier New, so rendered pages lay out the way they do in Office.
apt-get update
# The -nogui builds exist from Ubuntu 24.04 / Debian 12; older systems get the regular packages.
if apt-cache show libreoffice-writer-nogui >/dev/null 2>&1; then LO="libreoffice-writer-nogui libreoffice-calc-nogui libreoffice-impress-nogui"
else LO="libreoffice-writer libreoffice-calc libreoffice-impress"; fi
# shellcheck disable=SC2086
apt-get install -y --no-install-recommends $LO \
  poppler-utils qpdf ghostscript tesseract-ocr tesseract-ocr-eng pandoc imagemagick \
  fonts-liberation fonts-liberation2 fonts-crosextra-carlito fonts-crosextra-caladea fonts-dejavu-core fonts-noto-core \
  python3 python3-venv python3-pip unzip zip
rm -rf /var/lib/apt/lists/*

# Python libraries in their own environment (Ubuntu 24.04 blocks system-wide pip installs).
mkdir -p /opt/doctools
python3 -m venv /opt/doctools/venv
/opt/doctools/venv/bin/pip install --no-cache-dir --quiet --upgrade pip
/opt/doctools/venv/bin/pip install --no-cache-dir \
  python-docx openpyxl python-pptx docxtpl lxml pillow \
  pdfplumber pymupdf pypdf reportlab \
  pandas xlsxwriter pytesseract mammoth

# Node libraries for Bots that prefer JavaScript. Node comes with Playwright; skip quietly if it isn't there.
if command -v npm >/dev/null; then
  mkdir -p /opt/doctools/node
  (cd /opt/doctools/node && npm init -y >/dev/null && npm install --no-fund --no-audit --silent mammoth pdf-parse exceljs docx pptxgenjs) \
    || echo "warning: node document libraries not installed"
fi

install -m 0755 "$HELPER" /opt/doctools/teammates-doc.py
sed -i 's/\r$//' /opt/doctools/teammates-doc.py
printf '#!/bin/sh\nexec /opt/doctools/venv/bin/python /opt/doctools/teammates-doc.py "$@"\n' > /usr/local/bin/teammates-doc
# Python with the document libraries; and node with them on its module path.
printf '#!/bin/sh\nexec /opt/doctools/venv/bin/python "$@"\n' > /usr/local/bin/docpython
printf '#!/bin/sh\nNODE_PATH=/opt/doctools/node/node_modules exec node "$@"\n' > /usr/local/bin/docnode
chmod +x /usr/local/bin/teammates-doc /usr/local/bin/docpython /usr/local/bin/docnode
echo "$VERSION" > /opt/doctools/VERSION
echo "document tools $VERSION: $(soffice --version 2>/dev/null | head -1); $(tesseract --version 2>&1 | head -1)"
