FROM oven/bun:1.4.2@sha256:9114c058aeae42162ee16dd5084b95fe9473970bb6bcb5b232ab1630f0546895 AS release

WORKDIR /app
COPY package.json bun.lock ./
COPY apps/api/package.json apps/api/
COPY apps/extension/package.json apps/extension/
COPY apps/web/package.json apps/web/
COPY apps/web/vendor apps/web/vendor
COPY packages/contracts/package.json packages/contracts/
COPY packages/stream-protocol/package.json packages/stream-protocol/
COPY packages/time-core/package.json packages/time-core/
COPY packages/scheduler-core/package.json packages/scheduler-core/
COPY packages/notifier-core/package.json packages/notifier-core/
COPY packages/office-materials/package.json packages/office-materials/
COPY scripts/package.json scripts/
RUN --mount=type=cache,id=along-bun-downloads,target=/root/.bun/install/cache,sharing=locked \
    bun install --frozen-lockfile
# Only compiler inputs invalidate the API build; runtime assets/tests follow it.
COPY tsconfig.base.json ./
COPY packages/contracts/tsconfig.json packages/contracts/
COPY packages/contracts/src packages/contracts/src
COPY packages/stream-protocol/tsconfig.json packages/stream-protocol/
COPY packages/stream-protocol/src packages/stream-protocol/src
COPY packages/time-core/tsconfig.json packages/time-core/
COPY packages/time-core/src packages/time-core/src
COPY packages/scheduler-core/tsconfig.json packages/scheduler-core/
COPY packages/scheduler-core/src packages/scheduler-core/src
COPY packages/notifier-core/tsconfig.json packages/notifier-core/
COPY packages/notifier-core/src packages/notifier-core/src
COPY packages/office-materials/tsconfig.json packages/office-materials/
COPY packages/office-materials/src packages/office-materials/src
COPY apps/api/tsconfig.json apps/api/
COPY apps/api/src apps/api/src
RUN bun run build:api
COPY . .
ENV ROLE=all
ENV PORT=3000
EXPOSE 3000
CMD ["sh", "/app/infra/docker/container-start.sh", "bun", "--no-env-file", "apps/api/dist/main.js"]
