# EdgeReader static Actor image. Build from repository root:
#   docker build -f apify/Dockerfile .
# One copy of the shared processing code (repo-root context), Node.js 24,
# production dependencies only at runtime, non-root user, no browser/Rust/
# Wrangler/Cloudflare bindings in the final image.

FROM node:24-alpine AS builder
WORKDIR /repo
COPY apify/package.json apify/package-lock.json ./apify/
RUN npm --prefix apify ci --ignore-scripts=false
COPY src ./src
COPY apify/src ./apify/src
COPY apify/tsconfig.json ./apify/tsconfig.json
RUN npm --prefix apify run build

FROM node:24-alpine AS runtime
WORKDIR /app
COPY apify/package.json apify/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts=false && npm cache clean --force
COPY --from=builder /repo/apify/dist ./dist
COPY apify/.actor ./.actor
RUN mkdir -p /app/storage && chown -R node:node /app
USER node
# Heap cap bounds peak RSS growth on near-cap documents (see EVIDENCE memory
# methodology); it is a mitigation, not a 256 MiB guarantee.
ENV NODE_ENV=production \
    NODE_OPTIONS=--max-old-space-size=128 \
    APIFY_LOCAL_STORAGE_DIR=/app/storage
CMD ["node", "dist/main.js"]
