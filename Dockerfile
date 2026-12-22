# ─── Stage 1: Build frontend ───────────────────────────────────────────────
# Run on the build host (always amd64 in CI) — frontend output is platform-independent
# static files, so no QEMU emulation needed. This avoids the rollup native binary
# issue where npm fails to install the correct optional dep under emulation.
FROM --platform=$BUILDPLATFORM node:22-alpine AS build-frontend
# APP_VERSION is the git tag (e.g. v1.2.3) injected by CI at build time.
# Falls back to 'dev' if not provided (local docker build without the arg).
ARG APP_VERSION=dev
ENV APP_VERSION=$APP_VERSION
WORKDIR /app

# Copy workspace manifests first for better layer caching
COPY package.json package-lock.json* ./
COPY packages/shared/package.json ./packages/shared/
COPY packages/frontend/package.json ./packages/frontend/
COPY packages/backend/package.json ./packages/backend/

RUN npm ci

# Copy source and build
COPY packages/shared/ ./packages/shared/
COPY packages/frontend/ ./packages/frontend/

RUN npm run build -w @sectorama/shared
RUN npm run build -w @sectorama/frontend

# ─── Stage 2: Build backend ────────────────────────────────────────────────
FROM node:22-alpine AS build-backend
WORKDIR /app

# Build tools required to compile better-sqlite3 native module on Alpine (musl)
RUN apk add --no-cache python3 make g++

COPY package.json package-lock.json* ./
COPY packages/shared/package.json ./packages/shared/
COPY packages/backend/package.json ./packages/backend/
COPY packages/frontend/package.json ./packages/frontend/

RUN npm ci

COPY packages/shared/ ./packages/shared/
COPY packages/backend/ ./packages/backend/

RUN npm run build -w @sectorama/shared
RUN npm run build -w @sectorama/backend

# Remove devDependencies to slim the production node_modules
RUN npm prune --omit=dev

# npm creates packages/backend/node_modules only for dependencies it could not
# hoist to the root, so the directory may not exist. Create it so the copy in
# the production stage always has a source (an empty one if all were hoisted).
RUN mkdir -p packages/backend/node_modules

# ─── Stage 3: Production image ─────────────────────────────────────────────
FROM node:22-alpine AS production
WORKDIR /app

ENV NODE_ENV=production
# Keep the database in the /data volume declared below. Without this it would
# land in /app, inside the container's writable layer, and be lost whenever the
# container is recreated (e.g. on an image update). -e SQLITE_PATH=... still wins.
ENV SQLITE_PATH=/data/sectorama.db

# smartctl for disk discovery and SMART polling; fio for benchmark profiles
RUN apk add --no-cache smartmontools fio

# Copy production node_modules and compiled output from build-backend
COPY --from=build-backend /app/node_modules ./node_modules
# Copy any per-package node_modules npm didn't hoist to the root
# (always present, possibly empty: see the build-backend stage)
COPY --from=build-backend /app/packages/backend/node_modules ./packages/backend/node_modules
COPY --from=build-backend /app/packages/shared/dist ./packages/shared/dist
COPY --from=build-backend /app/packages/shared/package.json ./packages/shared/package.json
COPY --from=build-backend /app/packages/backend/dist ./packages/backend/dist
COPY --from=build-backend /app/packages/backend/package.json ./packages/backend/package.json

# Copy built frontend — served as static files by the backend
COPY --from=build-frontend /app/packages/frontend/dist ./public

# Persistent volume for SQLite database
VOLUME ["/data"]

EXPOSE 8888

HEALTHCHECK --interval=30s --timeout=10s --start-period=15s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8888/api/v1/health || exit 1

# Build args are scoped to the stage that declares them, so the APP_VERSION of
# build-frontend never reaches this stage; declare it again for the backend.
# Kept last so a new version does not invalidate the layers above.
ARG APP_VERSION=dev
ENV APP_VERSION=$APP_VERSION

CMD ["node", "packages/backend/dist/server.js"]
