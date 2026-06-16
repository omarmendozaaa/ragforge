# Imagen de un peer RAGForge para el harness P2P.
# node:24-slim (Debian/glibc) → los prebuilds de better-sqlite3/sqlite-vec funcionan sin toolchain.
FROM node:24-slim

WORKDIR /app

# Solo los paquetes necesarios para el plano P2P (sin la UI web → sin vite/react).
COPY package.json tsconfig.base.json ./
COPY packages/core ./packages/core
COPY packages/mcp ./packages/mcp
COPY packages/server ./packages/server
COPY apps/cli ./apps/cli

RUN npm install --no-fund --no-audit \
 && npm run build -w @ragforge/core \
 && npm run build -w @ragforge/mcp \
 && npm run build -w @ragforge/server \
 && npm run build -w ragforge-cli

# Datos efímeros del peer (clave ed25519 + SQLite); se pierden al destruir el contenedor.
ENV RAGFORGE_HOME=/data \
    RAGFORGE_DB=/data/data.db \
    RAGFORGE_PORT=7331
RUN mkdir -p /data

EXPOSE 7331
CMD ["node", "apps/cli/dist/index.js", "start"]
