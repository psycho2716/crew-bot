#!/bin/bash
# Installs Node.js (if missing or too old) and the pinned Playwright MCP server, so Bots can drive their
# own Chrome through Playwright. Used by the Docker image build and, on first use, on computers that predate it.
set -euo pipefail
PW_MCP_VERSION="${1:?usage: playwright.sh <@playwright/mcp version>}"

need_node=1
if command -v node >/dev/null 2>&1 && [ "$(node -p 'process.versions.node.split(".")[0]')" -ge 20 ]; then need_node=0; fi

if [ "$need_node" = 1 ]; then
  case "$(uname -m)" in
    x86_64) arch=x64 ;;
    aarch64|arm64) arch=arm64 ;;
    *) echo "Unsupported CPU: $(uname -m)" >&2; exit 1 ;;
  esac
  base=https://nodejs.org/dist/latest-v22.x
  tmp="$(mktemp -d)"
  curl -fsSL "$base/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
  file="$(awk -v a="linux-$arch.tar.gz" '$2 ~ a"$" {print $2; exit}' "$tmp/SHASUMS256.txt")"
  [ -n "$file" ] || { echo "Couldn't find a Node.js build for linux-$arch" >&2; exit 1; }
  curl -fsSL "$base/$file" -o "$tmp/$file"
  (cd "$tmp" && grep " $file\$" SHASUMS256.txt | sha256sum -c -) >/dev/null
  rm -rf /opt/node && mkdir -p /opt/node
  tar -xzf "$tmp/$file" -C /opt/node --strip-components=1
  ln -sf /opt/node/bin/node /opt/node/bin/npm /opt/node/bin/npx /usr/local/bin/
  rm -rf "$tmp"
fi

current="$(npm ls -g @playwright/mcp --depth=0 --json 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).dependencies["@playwright/mcp"].version)}catch{}})' || true)"
if [ "$current" != "$PW_MCP_VERSION" ]; then
  npm install -g --no-fund --no-audit "@playwright/mcp@$PW_MCP_VERSION" >/dev/null
fi
ln -sf "$(npm prefix -g)/bin/playwright-mcp" /usr/local/bin/playwright-mcp 2>/dev/null || true
echo "node $(node -v), @playwright/mcp $PW_MCP_VERSION"
