FROM oven/bun:1.4.2@sha256:9114c058aeae42162ee16dd5084b95fe9473970bb6bcb5b232ab1630f0546895 AS release

WORKDIR /app
COPY package.json bun.lock ./
COPY apps/api/package.json apps/api/
COPY apps/desktop/package.json apps/desktop/
COPY apps/web/package.json apps/web/
COPY packages/contracts/package.json packages/contracts/
COPY packages/stream-protocol/package.json packages/stream-protocol/
COPY packages/time-core/package.json packages/time-core/
COPY packages/office-materials/package.json packages/office-materials/
COPY scripts/package.json scripts/
RUN --mount=type=cache,id=along-bun-downloads,target=/root/.bun/install/cache,sharing=locked \
    bun install --frozen-lockfile
COPY . .
ENV ROLE=all
ENV PORT=3000
EXPOSE 3000
CMD ["sh", "/app/infra/docker/container-start.sh", "bun", "--no-env-file", "apps/api/src/main.ts"]
