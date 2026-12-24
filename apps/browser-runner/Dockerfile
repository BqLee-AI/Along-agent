FROM node:24-bookworm-slim AS egress
WORKDIR /app
RUN install -d -m 0755 -o 10002 -g 10002 /run/along-egress
COPY http.mjs public-page.mjs interactive-egress.mjs egress.mjs ./
COPY test/ ./test/
USER 10002:10002
CMD ["node", "egress.mjs"]

FROM mcr.microsoft.com/playwright:v1.64.1-noble@sha256:2f05f8a734509a7b3f26a912639488ee08f58a7b292d14d62271bcff9038768f AS runner
WORKDIR /app
COPY runtime-manifest/package.json runtime-manifest/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && install -d -m 0755 -o 10001 -g 10001 /run/along-browser
COPY auth.mjs http.mjs public-page.mjs render.mjs runner.mjs interactive-egress.mjs browser-pipe.mjs dom-core.mjs browser-dom.mjs interactive.mjs ./
COPY test/ ./test/
ENV HOME=/tmp XDG_CACHE_HOME=/tmp/.cache
USER 10001:10001
CMD ["node", "runner.mjs"]
