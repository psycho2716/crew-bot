# Crewbot server + web app, one image (Railway builds this from the repo root).
# The server serves the API and the built web app on the same domain.

FROM node:24-slim AS build
WORKDIR /app
# Build tools in case a native module (better-sqlite3) has no prebuilt binary for this platform.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ ca-certificates && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci --workspaces --include-workspace-root --no-audit --no-fund
COPY server server
COPY web web
RUN npm run build -w web && npm run build -w server
# Production dependencies only, for the final image.
RUN npm ci --workspaces --include-workspace-root --omit=dev --no-audit --no-fund
# onnxruntime-node ships macOS and Windows binaries too; this image only runs on Linux.
RUN rm -rf node_modules/onnxruntime-node/bin/napi-v*/darwin node_modules/onnxruntime-node/bin/napi-v*/win32
# Voice ID speaker model (WeSpeaker ResNet34, VoxCeleb, Apache-2.0), checked against its known hash.
RUN mkdir -p server/models && node -e "\
  const url='https://huggingface.co/Wespeaker/wespeaker-voxceleb-resnet34/resolve/main/voxceleb_resnet34.onnx';\
  const sha='9fea6516d7ad6bf0a76c7689f5a49b65d330fad6dde96c91bb4435ffbfe056a1';\
  fetch(url).then(r=>{if(!r.ok)throw new Error('model download '+r.status);return r.arrayBuffer()}).then(b=>{\
    const buf=Buffer.from(b);const h=require('crypto').createHash('sha256').update(buf).digest('hex');\
    if(h!==sha)throw new Error('model hash mismatch '+h);require('fs').writeFileSync('server/models/voxceleb_resnet34.onnx',buf)})\
  .catch(e=>{console.error(e);process.exit(1)})"

FROM node:24-slim
WORKDIR /app
# ffmpeg decodes voice clips for Voice ID (server/src/voiceprint-engine.ts).
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates ffmpeg && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/server/package.json server/
COPY --from=build /app/server/dist server/dist
COPY --from=build /app/server/migrations server/migrations
COPY --from=build /app/server/models server/models
COPY --from=build /app/web/dist web/dist
# The Playwright installer the server copies into Bot computers (server/src/playwright.ts).
COPY docker/desktop/playwright.sh docker/desktop/playwright.sh
COPY docker/desktop/doctools.sh docker/desktop/teammates-doc.py docker/desktop/
USER node
EXPOSE 8080
CMD ["node", "server/dist/index.js"]
