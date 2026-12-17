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

FROM node:24-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/server/package.json server/
COPY --from=build /app/server/dist server/dist
COPY --from=build /app/server/migrations server/migrations
COPY --from=build /app/web/dist web/dist
# The Playwright installer the server copies into Bot computers (server/src/playwright.ts).
COPY docker/desktop/playwright.sh docker/desktop/playwright.sh
COPY docker/desktop/doctools.sh docker/desktop/teammates-doc.py docker/desktop/
USER node
EXPOSE 8080
CMD ["node", "server/dist/index.js"]
