FROM oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8 AS workspace-deps

WORKDIR /app
COPY package.json bun.lock ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY packages/contracts/package.json packages/contracts/
COPY packages/stream-protocol/package.json packages/stream-protocol/
COPY packages/time-core/package.json packages/time-core/
COPY packages/office-materials/package.json packages/office-materials/
COPY scripts/package.json scripts/
RUN --mount=type=cache,id=along-bun-downloads,target=/root/.bun/install/cache,sharing=locked \
    bun install --frozen-lockfile

FROM node:24-bookworm-slim AS web-node

FROM web-node AS web-build
WORKDIR /app
COPY --from=workspace-deps /usr/local/bin/bun /usr/local/bin/bun
COPY --from=workspace-deps /app/ ./
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
RUN ALONG_WEB_STANDALONE=1 bun run --filter @along/web build

FROM web-node AS web
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    HOSTNAME=0.0.0.0 \
    PORT=3100 \
    API_BASE=http://api:3000 \
    APP_ORIGIN=http://localhost:3100
COPY --from=web-build --chown=node:node /app/apps/web/.next/standalone/ ./
COPY --from=web-build --chown=node:node /app/apps/web/.next/static/ apps/web/.next/static/
COPY --from=web-build --chown=node:node /app/apps/web/public/ apps/web/public/
USER node
EXPOSE 3100
CMD ["node", "apps/web/server.js"]

# Keep the API image as the default target for existing builds and CI.
FROM workspace-deps AS release
COPY . .
ENV ROLE=all
ENV PORT=3000
EXPOSE 3000
CMD ["sh", "/app/infra/docker/container-start.sh", "bun", "--no-env-file", "apps/api/src/main.ts"]
