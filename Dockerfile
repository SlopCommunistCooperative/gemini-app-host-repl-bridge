# syntax=docker/dockerfile:1

FROM node:22-slim AS builder

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
COPY scripts/build-agent.mjs ./scripts/build-agent.mjs
RUN npm run build

FROM node:22-slim AS runtime

RUN apt-get update -qq \
    && apt-get install -y --no-install-recommends ca-certificates openssh-client \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --omit=optional \
    && npm cache clean --force

COPY --from=builder /app/dist ./dist
COPY scripts/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh \
    && mkdir -p /data \
    && chown -R node:node /app /data

ENV NODE_ENV=production \
    HOST_REPL_HOST=0.0.0.0 \
    HOST_REPL_PORT=18766 \
    HOST_REPL_DIR=/data \
    HOST_REPL_NODES_CONFIG=/data/nodes.json \
    HOST_REPL_INHERIT_SHELL_ENV=0

USER node

EXPOSE 18766
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:' + (process.env.HOST_REPL_PORT || 18766) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
