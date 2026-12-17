# EdgeReader Actor image. Build from repository root:
#   docker build -f apify/Dockerfile .
# One copy of the shared processing code (repo-root context), Node.js 24,
# production dependencies only at runtime, non-root user.
# The default target is runtime-static. The separate Dockerfile.hybrid
# selects runtime-hybrid for an explicit hybrid build.

# Rust bridge builder: pinned OxiBrowser rev via Cargo.lock (git dependency).
# Build-only toolchain; nothing from this stage reaches the runtime except
# the release binary and the upstream license notice.
FROM rust:1.96-slim@sha256:31ee7fc65186be7e0e0ccb3f2ca305f14e4739e7642a1ae65753aa5d7b874523 AS rust-builder
RUN apt-get update && apt-get install -y --no-install-recommends \
      gcc g++ make cmake ninja-build golang-go perl pkg-config \
      libfontconfig1-dev libclang-dev clang python3 git \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /build
COPY apify/browser ./browser
RUN cargo build --release --locked --manifest-path browser/Cargo.toml

FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS builder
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
RUN npm --prefix apify run build && npm --prefix apify run build:hybrid

# Hybrid runtime (opt-in only): Node 24 + Rust OxiBrowser bridge, running
# the hybrid entrypoint (static-first with contained browser fallback).
# Debian trixie-slim (glibc) matches the rust:1.96-slim builder: an
# Alpine/musl runtime cannot execute the glibc-linked bridge (S5 CI
# finding), and bookworm's older glibc/libpng names mismatch the builder.
# Build with --target runtime-hybrid or with Dockerfile.hybrid.
FROM node:24-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7 AS runtime-hybrid
LABEL org.opencontainers.image.licenses="Elastic-2.0"
# Bridge binary's system libraries (ldd-verified locally): fontconfig/freetype
# (render stack), libstdc++, png/brotli decoders. Build-only deps stay out.
RUN apt-get update && apt-get install -y --no-install-recommends \
      libfontconfig1 libfreetype6 libpng16-16t64 libbrotli1 libstdc++6 \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY apify/package.json apify/package-lock.json ./
# npm is needed only during image construction. Remove its bundled packages
# from the runtime filesystem after installing the locked application dependencies.
RUN npm ci --omit=dev --ignore-scripts=false && npm cache clean --force \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
COPY --from=builder /repo/apify/dist ./dist
COPY --from=rust-builder /build/browser/target/release/edgereader-browser /usr/local/bin/edgereader-browser
COPY apify/browser/UPSTREAM-LICENSE ./licenses/oxibrowser-LICENSE
COPY apify/.actor-hybrid ./.actor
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
    EDGEREADER_BROWSER_BINARY=/usr/local/bin/edgereader-browser \
    APIFY_LOCAL_STORAGE_DIR=/app/storage
CMD ["node", "dist/main-hybrid.js"]

# Static-only runtime (DEFAULT, last stage): identical Actor bundle WITHOUT
# the browser binary or its system libraries. The gate defaults off and the
# binary path env is unset, so hybrid mode in this image can never launch a
# browser (S5.2 isolation).
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS runtime-static
LABEL org.opencontainers.image.licenses="Elastic-2.0"
WORKDIR /app
COPY apify/package.json apify/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
# Only the static bundle crosses into this stage: the hybrid entrypoint
# (dist/main-hybrid.js) and its gate env knobs must not exist in the
# static release artifact at all.
COPY --from=builder /repo/apify/dist/main.js ./dist/main.js
COPY apify/.actor ./.actor
RUN mkdir -p /app/storage && chown -R node:node /app
USER node
ENV NODE_ENV=production \
    NODE_OPTIONS=--max-old-space-size=128 --max-semi-space-size=4 \
    MALLOC_ARENA_MAX=2 \
    APIFY_LOCAL_STORAGE_DIR=/app/storage
CMD ["node", "dist/main.js"]
