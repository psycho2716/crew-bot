# Local Linux computer for Crewbot: Ubuntu 24.04 LTS with an XFCE desktop on Xvfb, VNC per screen, xdotool for input,
# and Playwright MCP for structured browser control.
# The server builds this image the first time a user picks "Local Docker" in Settings → Computer.
FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    TZ=Etc/UTC \
    RESOLUTION=1280x800x24

RUN apt-get update && apt-get install -y --no-install-recommends \
      xvfb x11vnc x11-utils xdotool imagemagick dbus-x11 \
      xfce4 xfce4-terminal xfdesktop4 xfwm4 thunar mousepad \
      fonts-dejavu-core fonts-noto-color-emoji fonts-liberation \
      procps psmisc ca-certificates curl wget gnupg git jq unzip zip nano less tzdata \
      python3 python3-pip python3-venv software-properties-common \
    && rm -rf /var/lib/apt/lists/*

# Browser. Ubuntu's own chromium is a snap (no snapd in containers), so:
# amd64 gets Google Chrome from Google's apt repo; arm64 gets a non-snap Chromium build (xtradeb PPA).
RUN set -eux; arch="$(dpkg --print-architecture)"; \
    if [ "$arch" = "amd64" ]; then \
      install -d -m 0755 /etc/apt/keyrings; \
      curl -fsSL https://dl.google.com/linux/linux_signing_key.pub | gpg --dearmor -o /etc/apt/keyrings/google-chrome.gpg; \
      echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/google-chrome.gpg] https://dl.google.com/linux/chrome/deb/ stable main" > /etc/apt/sources.list.d/google-chrome.list; \
      apt-get update; apt-get install -y --no-install-recommends google-chrome-stable; \
    else \
      add-apt-repository -y ppa:xtradeb/apps; \
      apt-get update; apt-get install -y --no-install-recommends chromium; \
      printf '#!/bin/sh\nexec /usr/bin/chromium "$@"\n' > /usr/local/bin/google-chrome; chmod +x /usr/local/bin/google-chrome; \
    fi; \
    rm -rf /var/lib/apt/lists/*; \
    google-chrome --version

# Playwright MCP (pinned; keep in step with PLAYWRIGHT_MCP_VERSION in server/src/playwright.ts). Bots drive their own
# Chrome through it over the local DevTools port, so it needs Node but no bundled browser.
COPY playwright.sh /usr/local/bin/teammates-playwright-install
RUN sed -i 's/$//' /usr/local/bin/teammates-playwright-install && chmod +x /usr/local/bin/teammates-playwright-install     && /usr/local/bin/teammates-playwright-install 0.0.86

# Document tools: LibreOffice (headless render/convert), poppler, Tesseract OCR, office-compatible fonts,
# python-docx/openpyxl/python-pptx/PyMuPDF and the teammates-doc helper. Version in step with DOCTOOLS_VERSION
# in server/src/doctools.ts.
COPY doctools.sh teammates-doc.py /tmp/doctools/
RUN sed -i 's/\r$//' /tmp/doctools/doctools.sh && bash /tmp/doctools/doctools.sh 2 /tmp/doctools/teammates-doc.py && rm -rf /tmp/doctools

COPY screen.sh /usr/local/bin/teammates-screen
COPY start.sh /usr/local/bin/teammates-start
RUN sed -i 's/\r$//' /usr/local/bin/teammates-screen /usr/local/bin/teammates-start && chmod +x /usr/local/bin/teammates-screen /usr/local/bin/teammates-start && mkdir -p /root/teammates/profiles /root/teammates/files

WORKDIR /root
# One VNC port per screen: :99 -> 5900, :100 -> 5901, :101 -> 5902, :102 -> 5903.
EXPOSE 5900 5901 5902 5903
CMD ["/usr/local/bin/teammates-start"]
