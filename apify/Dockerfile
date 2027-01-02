# EdgeReader Actor image. Build from repository root:
#   docker build -f apify/Dockerfile .
# One copy of the shared processing code (repo-root context), Node.js 24,
# production dependencies only at runtime, non-root user.
# The default target is runtime-static. The separate Dockerfile.hybrid
# selects runtime-hybrid for an explicit hybrid build.

# Rust bridge builder: pinned OxiBrowser rev via Cargo.lock (git dependency).
# Build-only toolchain; nothing from this stage reaches the runtime except
# the release binary and the upstream license notice.
FROM rust:1.96-alpine@sha256:a41f7740f8b45d45795624eec13a8b42263cc700f19f7e4e86e04d3dda08a479 AS rust-builder
# Build against musl for the Alpine runtime. Bindgen and the native
# dependencies need clang, headers, and the C/C++ and Go toolchains.
RUN apk add --no-cache build-base cmake ninja go perl pkgconf \
      fontconfig-dev freetype-dev libpng-dev brotli-dev clang clang-dev llvm-dev python3 git
ENV RUSTFLAGS="-C target-feature=-crt-static"
WORKDIR /build
COPY apify/browser ./browser
RUN cargo build --release --locked --manifest-path browser/Cargo.toml

FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS builder
WORKDIR /repo
# Root lockfile first: shared src/ resolves canonical deps (cheerio, hono
# types) from /repo/node_modules; esbuild bundling in the apify package
# depends on that resolution (S4.1 CI diagnosis: cheerio/slim unresolved).
COPY package.json package-lock.json ./
COPY vendor ./vendor
RUN npm ci
COPY apify/package.json apify/package-lock.json ./apify/
COPY apify/vendor ./apify/vendor
RUN npm --prefix apify ci
COPY src ./src
COPY apify/src ./apify/src
COPY apify/tsconfig.json ./apify/tsconfig.json
RUN npm --prefix apify run build && npm --prefix apify run build:hybrid

# Hybrid runtime (opt-in only): Node 24 + Rust OxiBrowser bridge, running
# the hybrid entrypoint (static-first with contained browser fallback).
# The bridge and runtime both use musl. Keep the runtime on the same
# Alpine base as the static image to reduce the operating-system surface.
# Build with --target runtime-hybrid or with Dockerfile.hybrid.
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS runtime-hybrid
LABEL org.opencontainers.image.licenses="Elastic-2.0"
# CVE-2026-124747 (HIGH, busybox wget FTP-resume heap overflow): the pinned
# node:24-alpine digest still ships busybox 1.38.0-r9 and upstream had not
# republished the tag when verified (2026-12-25), so refresh the busybox-
# origin packages from the Alpine v3.25 repository (fix >= 1.38.0-r12).
# Runtime libraries for the musl bridge. The image tests execute the binary
# and verify its dynamic dependencies. Build-only tools stay out.
RUN apk add --no-cache 'busybox>=1.38.0-r12' 'busybox-binsh>=1.38.0-r12' 'ssl_client>=1.38.0-r12' \
      fontconfig freetype libpng brotli-libs libstdc++ setpriv util-linux-misc
WORKDIR /app
COPY apify/package.json apify/package-lock.json ./
COPY apify/vendor ./vendor
# npm is needed only during image construction. Remove its bundled packages
# from the runtime filesystem after installing the locked application dependencies.
RUN npm ci --omit=dev --ignore-scripts=false && npm cache clean --force \
    && rm -rf ./vendor /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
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
# CVE-2026-124747 (HIGH, busybox wget FTP-resume heap overflow): the pinned
# base digest ships busybox 1.38.0-r9 (fix >= 1.38.0-r12; upstream had not
# republished node:24-alpine when verified on 2026-12-25). Refresh the
# busybox-origin packages from the Alpine v3.25 repository at build time.
# No runtime library is added: busybox is already in the base image.
RUN apk add --no-cache 'busybox>=1.38.0-r12' 'busybox-binsh>=1.38.0-r12' 'ssl_client>=1.38.0-r12'
WORKDIR /app
COPY apify/package.json apify/package-lock.json ./
COPY apify/vendor ./vendor
RUN npm ci --omit=dev && npm cache clean --force \
    && rm -rf ./vendor /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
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
