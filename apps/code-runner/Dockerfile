FROM node:24-bookworm-slim AS runner
WORKDIR /app

# Install locked Python 3.11 + scientific/office packages into a read-only venv.
# BuildKit/apt avoids any runtime pip/npm install while network_mode is none.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
      python3 \
      python3-venv \
      util-linux \
      ca-certificates \
      fonts-dejavu-core \
      libjpeg62-turbo \
      zlib1g \
      libfreetype6 \
      libpng16-16 \
      libopenblas0 \
    && rm -rf /var/lib/apt/lists/* \
    && python3 -m venv /opt/venv \
    && /opt/venv/bin/pip install --no-cache-dir \
      "numpy==2.2.6" \
      "pandas==2.3.1" \
      "openpyxl==3.1.5" \
      "python-docx==1.2.0" \
      "pypdf==5.9.0" \
      "matplotlib==3.10.3" \
      "pillow==11.3.0" \
    && groupadd -g 10003 sandboxjob \
    && useradd -u 10003 -g 10003 -M -s /usr/sbin/nologin sandboxjob \
    && groupadd -g 10004 sandboxsock \
    && install -d -m 0750 -o 0 -g 10004 /run/along-sandbox \
    && install -d -m 0711 -o 0 -g 0 /tmp/jobs \
    && chmod -R a-w /opt/venv

COPY auth.mjs http.mjs sandbox.mjs runner.mjs ./
COPY test/ ./test/

ENV SANDBOX_RUNNER_SOCKET=/run/along-sandbox/runner.sock \
    SANDBOX_RUNNER_SOCKET_GID=10004 \
    SANDBOX_JOBS_ROOT=/tmp/jobs \
    MPLBACKEND=Agg

# Controller runs as UID 0 ONLY with cap_drop=[ALL] + cap_add=[SETUID,SETGID,CHOWN,KILL]
# (no DAC_OVERRIDE/DAC_READ_SEARCH/SYS_ADMIN). Untrusted job processes drop via setpriv to
# UID/GID 10003 with cleared supplementary groups, no-new-privileges, and CapEff=0.
USER 0:0
CMD ["node", "runner.mjs"]
