FROM node:22-alpine AS builder
WORKDIR /app

COPY shared/package.json shared/package-lock.json* ./shared/
COPY shared/tsconfig.json ./shared/
COPY shared/src ./shared/src
RUN npm --prefix shared install && npm --prefix shared run build

COPY qq-bot/package.json qq-bot/package-lock.json* ./qq-bot/
COPY qq-bot/tsconfig.json ./qq-bot/
COPY qq-bot/src ./qq-bot/src
RUN npm --prefix qq-bot install --install-links=true && npm --prefix qq-bot run build

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production

COPY --from=builder /app/shared/package.json ./shared/package.json
COPY --from=builder /app/shared/dist ./shared/dist
COPY --from=builder /app/qq-bot/package.json ./qq-bot/package.json
COPY --from=builder /app/qq-bot/node_modules ./qq-bot/node_modules
COPY --from=builder /app/qq-bot/dist ./qq-bot/dist

RUN addgroup -S app && adduser -S app -G app && chown -R app:app /app
USER app

EXPOSE 3900
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.QQ_BOT_WEBHOOK_PORT || 3900) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "qq-bot/dist/index.js"]
