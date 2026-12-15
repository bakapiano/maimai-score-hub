FROM node:22.23.4-alpine AS builder

# Build shared package first
WORKDIR /app/shared
COPY shared/package*.json ./
RUN npm ci
COPY shared/ ./
RUN npm run build

# Build backend
WORKDIR /app/backend
COPY backend/package*.json ./
RUN npm install --install-links=true
COPY backend/ ./
RUN npm run build

FROM node:22.23.4-alpine AS runtime-base

# Node backports the Brotli fix while retaining its 1.1.0 version string.
RUN node -e "if (!Number.isInteger(require('node:zlib').constants.BROTLI_DECODER_ERROR_FORMAT_BLOCK_SWITCH)) throw new Error('CVE-2026-111497 runtime patch required')"

# 安装 fontconfig 以支持字体渲染，以及 curl 用于健康检查
# Bound the CDN attempt on mainland hosts. The fallback changes only the
# download location; Alpine's trusted package-signing keys remain unchanged.
RUN if ! timeout -k 10 90 apk add --no-cache fontconfig curl; then \
      sed 's|https://dl-cdn.alpinelinux.org/alpine|https://mirrors.tuna.tsinghua.edu.cn/alpine|g' \
        /etc/apk/repositories > /tmp/apk-repositories; \
      timeout -k 10 180 apk --repositories-file /tmp/apk-repositories add --no-cache fontconfig curl; \
    fi \
    && rm -f /tmp/apk-repositories

# Copy built shared package so install-links can copy it
WORKDIR /app/shared
COPY --from=builder /app/shared/ ./

# Dedicated migration target containing mongodb/bson + postgresql17-client (`psql`)
# for one-time MongoDB -> PostgreSQL archive/live cutover (A04).
FROM runtime-base AS migration

RUN if ! timeout -k 10 90 apk add --no-cache postgresql17-client; then \
      sed 's|https://dl-cdn.alpinelinux.org/alpine|https://mirrors.tuna.tsinghua.edu.cn/alpine|g' \
        /etc/apk/repositories > /tmp/apk-repositories; \
      timeout -k 10 180 apk --repositories-file /tmp/apk-repositories add --no-cache postgresql17-client; \
    fi \
    && rm -f /tmp/apk-repositories

WORKDIR /app/backend
COPY backend/package*.json ./
RUN npm install --install-links=true

COPY --from=builder /app/backend/dist ./dist
COPY backend/assets ./assets

# Build-time smoke check ensuring archive & live Mongo migration dependencies are present.
RUN psql --version \
    && node -e "require('bson'); require('mongodb'); console.log('migration deps ok');"

ENV NODE_OPTIONS="--max-old-space-size=3072"
ENV MALLOC_ARENA_MAX=2

CMD ["node", "dist/scripts/migrate-mongo-to-pg.js"]

# Default production runtime target (lean --omit=dev).
FROM runtime-base AS runtime

WORKDIR /app/backend
COPY backend/package*.json ./
RUN npm install --install-links=true --omit=dev

COPY --from=builder /app/backend/dist ./dist
COPY backend/assets ./assets

EXPOSE 9050

ENV NODE_OPTIONS="--max-old-space-size=3072"
ENV MALLOC_ARENA_MAX=2

CMD ["node", "dist/main"]
