# FreeTunes bot. Build from the repository root (captain-definition there points here): it reuses ui/src/ante.ts.
FROM node:22-slim
WORKDIR /app
# deps at /app/node_modules, so both bot/src and ui/src resolve them
COPY bot/package.json bot/package-lock.json ./
RUN npm ci --omit=dev
COPY ui/src/ante.ts ui/src/cbor.ts ui/src/
COPY bot/src bot/src
WORKDIR /app/bot
ENV DATA_DIR=/data
CMD ["node", "src/main.js"]
