FROM postgres:16-alpine
WORKDIR /app
COPY infra/db/init-roles.sql infra/db/
COPY infra/migrations/*.sql infra/migrations/
COPY scripts/db/apply.sh scripts/db/
COPY infra/docker/*.sh infra/docker/
