# EdgeReader Actor image. Build from repository root:
#   docker build -f apify/Dockerfile .
# One copy of the shared processing code (repo-root context), Node.js 24,
# production dependencies only at runtime, non-root user.
# The DEFAULT (last) stage is `runtime-static`: a plain build — and the
# Apify platform build, which takes the last stage — ships the static-only
# image with no browser binary or libraries. The browser-capable `runtime`
# stage is opt-in only (`--target runtime`) and must stay ABOVE the default.

FROM node:24-alpine AS builder
WORKDIR /repo
# Root lockfile first: shared src/ resolves canonical deps (cheerio, hono
# types) from /repo/node_modules; esbuild bundling in the apify package
# depends on that resolution (S4.1 CI diagnosis: cheerio/slim unresolved).
COPY package.json package-lock.json ./
RUN npm ci
COPY apify/package.json apify/package-lock.json ./apify/
RUN npm --prefix apify ci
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
# Allocator settings measured in S4.1 (scripts/memory-benchmark.mjs): small
# semi-space + arena bound reduce retained heap capacity/RSS growth across
# sequential items. These bound -- but do not by themselves guarantee -- the
# 256 MiB envelope; the Actor 1 MiB fetch profile in router.ts is the primary
# control. (Local/container measurements only; hosted accounting differs.)
ENV NODE_ENV=production \
    NODE_OPTIONS=--max-old-space-size=128 --max-semi-space-size=4 \
    MALLOC_ARENA_MAX=2 \
    APIFY_LOCAL_STORAGE_DIR=/app/storage
CMD ["node", "dist/main.js"]

# Static release target (DEFAULT, last stage): identical Actor bundle with
# no browser binary or libraries, and no EDGEREADER_BROWSER_* env wiring.
FROM node:24-alpine AS runtime-static
WORKDIR /app
COPY apify/package.json apify/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=builder /repo/apify/dist ./dist
COPY apify/.actor ./.actor
RUN mkdir -p /app/storage && chown -R node:node /app
USER node
ENV NODE_ENV=production \
    NODE_OPTIONS=--max-old-space-size=128 --max-semi-space-size=4 \
    MALLOC_ARENA_MAX=2 \
    APIFY_LOCAL_STORAGE_DIR=/app/storage
CMD ["node", "dist/main.js"]
