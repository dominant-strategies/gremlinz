# Egg image: egg supervisor + gremlin runtime (Hermes, from dominant-strategies/gremlin-runtime). Build:
#   docker buildx build --platform linux/amd64 -f egg.Dockerfile \
#     --build-arg HERMES_RUNTIME_REF=<commit sha of gremlin-runtime> -t gremlins/egg .
# Deployed by digest only (cloud-init pins image@sha256:…), never by tag.
#
# Users: the egg and gremlin-run start as root to supervise process groups and set child credentials.
#   gremlin owns private state and runs the gateway, MCP and health worker. gremlin-agent runs Hermes.
#   gremlin-helper runs delegated shell work and shares only Hermes' work folder by default.
# /opt/gremlin-runtime (plugin, skills, Hermes source) and /app are root-owned.

ARG HERMES_RUNTIME_REF=f4a630917fef53af9a8076f73eb06c2bb1854141
ARG GREMLIN_BUILD_COMMIT=unknown

FROM node:24.22.1-slim@sha256:be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c AS build
# CVE-2026-111497 (Node2Shell, Brotli decoder out-of-bounds write): fail the build on a Node without the fix. The fix
# is a cherry-pick (process.versions.brotli still says 1.2.0); it also added this zlib constant, so its presence proves it.
RUN node -e "if (require('zlib').constants.BROTLI_DECODER_ERROR_FORMAT_BLOCK_SWITCH === undefined) { console.error('Node ' + process.version + ' lacks the CVE-2026-111497 fix: use 22.23.4+, 24.22.1+ or 26.12.1+'); process.exit(1) }"
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages packages
COPY apps/launch/package.json apps/launch/package.json
# The site workspace's file: dependency (Quai Smart Wallet SDK) must exist for npm ci, even though the egg doesn't use it.
COPY apps/launch/vendor apps/launch/vendor
RUN npm ci --workspaces --include-workspace-root \
 && npx tsc -b packages/hatch packages/treasury packages/hosting packages/egg packages/gremlin-mcp \
 && npm prune --omit=dev --workspaces --include-workspace-root
# Camoufox's patched Firefox, baked in: a gremlin should not have to download ~200 MB on its first sign-up.
ENV XDG_CACHE_HOME=/opt/camoufox-cache
RUN cd /app && ./node_modules/.bin/camoufox fetch \
 && ./node_modules/.bin/camoufox version

FROM node:24.22.1-slim@sha256:be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c AS hermes
ARG HERMES_RUNTIME_REF
RUN printf '%s' "$HERMES_RUNTIME_REF" | grep -Eq '^[a-f0-9]{40}$'
COPY --from=ghcr.io/astral-sh/uv:0.11 /uv /usr/local/bin/uv
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates build-essential && rm -rf /var/lib/apt/lists/*
ENV UV_PYTHON_INSTALL_DIR=/opt/python
RUN uv python install 3.14
RUN git init -q /opt/gremlin-runtime \
 && cd /opt/gremlin-runtime \
 && git remote add origin https://github.com/dominant-strategies/gremlin-runtime.git \
 && git fetch -q --depth 1 origin "$HERMES_RUNTIME_REF" \
 && git checkout -q FETCH_HEAD \
 && git log -1 --format='gremlin-runtime %H %s' \
 && git rev-parse HEAD > .runtime-commit \
 && rm -rf .git
COPY packages/gremlin-mcp/patch-runtime-policy.py /tmp/patch-runtime-policy.py
RUN "$(uv python find 3.14)" /tmp/patch-runtime-policy.py /opt/gremlin-runtime/gremlin/plugin/gremlin/__init__.py
RUN PY=$(uv python find 3.14) \
 && cd /opt/gremlin-runtime \
 && "$PY" -m pm.build_env --source . --python "$PY" --out /opt/hermes/venv --extra mcp --record-selection \
 && /opt/hermes/venv/bin/hermes --version

# xmrig (GPL-3.0-or-later, https://github.com/xmrig/xmrig), for mining as a last resort or a deliberate strategy
# (packages/gremlin-mcp/src/health/miner.ts). Pinned release, verified by sha256: the official static binary on amd64;
# arm64 has no official Linux binary, so it is built from the same release's source (TLS and hwloc off: the pool is
# plain stratum+tcp; libuv linked statically (Debian ships it as libuv_a.a) so the runtime image needs nothing extra).
FROM node:24.22.1-slim@sha256:be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c AS xmrig
ARG TARGETARCH
ARG XMRIG_VERSION=6.26.0
ARG XMRIG_X64_SHA256=fc6f8ae5f64e4f17481f7e3be29a1c56949f216a998414188003eae1db20c9e5
ARG XMRIG_SRC_SHA256=5005144e78571f26586410c2b2ede2b0c72afe22f97f1708ea24cfb253c3939b
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*
WORKDIR /x
RUN set -eu; \
    if [ "$TARGETARCH" = amd64 ]; then \
      curl -fsSLo x.tgz "https://github.com/xmrig/xmrig/releases/download/v${XMRIG_VERSION}/xmrig-${XMRIG_VERSION}-linux-static-x64.tar.gz"; \
      echo "${XMRIG_X64_SHA256}  x.tgz" | sha256sum -c -; \
      tar xzf x.tgz; install -m 0755 "xmrig-${XMRIG_VERSION}/xmrig" /usr/local/bin/xmrig; \
    else \
      apt-get update && apt-get install -y --no-install-recommends build-essential cmake libuv1-dev; \
      curl -fsSLo src.tgz "https://github.com/xmrig/xmrig/archive/refs/tags/v${XMRIG_VERSION}.tar.gz"; \
      echo "${XMRIG_SRC_SHA256}  src.tgz" | sha256sum -c -; \
      tar xzf src.tgz; mkdir "xmrig-${XMRIG_VERSION}/build"; cd "xmrig-${XMRIG_VERSION}/build"; \
      cmake .. -DWITH_HWLOC=OFF -DWITH_TLS=OFF -DWITH_OPENCL=OFF -DWITH_CUDA=OFF -DUV_LIBRARY="/usr/lib/$(gcc -dumpmachine)/libuv_a.a"; \
      make -j"$(nproc)"; install -m 0755 xmrig-notls /usr/local/bin/xmrig; \
    fi; \
    /usr/local/bin/xmrig --version

FROM node:24.22.1-slim@sha256:be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c
ARG HERMES_RUNTIME_REF
ARG GREMLIN_BUILD_COMMIT
ENV HERMES_RUNTIME_REF=$HERMES_RUNTIME_REF GREMLIN_BUILD_COMMIT=$GREMLIN_BUILD_COMMIT
LABEL org.opencontainers.image.revision=$GREMLIN_BUILD_COMMIT ai.gremlinz.runtime.revision=$HERMES_RUNTIME_REF
LABEL org.opencontainers.image.source=https://github.com/dominant-strategies/gremlinz \
      org.opencontainers.image.description="Gremlin egg: egg supervisor + gremlin runtime (Hermes). Includes xmrig 6.26.0 (GPL-3.0-or-later, source: https://github.com/xmrig/xmrig/tree/v6.26.0) at /usr/local/bin/xmrig." \
      org.opencontainers.image.licenses="MIT AND GPL-3.0-or-later"
# The service account owns wallet state. Hermes has a separate account and may only sudo to its unprivileged helper.
# Debian security fixes published since the base image was built go in at build time; the gremlin applies later ones
# itself (security_patch_os).
# Camoufox/Firefox runtime (the signup browser) and Xvfb for `headless: "virtual"`.
RUN apt-get update && apt-get upgrade -y && apt-get install -y --no-install-recommends \
      git ca-certificates procps sudo util-linux \
      libgtk-3-0 libdbus-glib-1-2 libxt6 libx11-xcb1 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 \
      libgbm1 libasound2 libpango-1.0-0 libcairo2 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 \
      libxkbcommon0 libatspi2.0-0 libnss3 libnspr4 libxss1 libxext6 libxi6 libxcursor1 libxrender1 \
      fonts-liberation xvfb \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --system gremlin && useradd --system --gid gremlin --home-dir /var/lib/gremlin --shell /bin/bash gremlin \
 && groupadd --system gremlin-work \
 && useradd --system --user-group --home-dir /var/lib/gremlin-hermes --shell /bin/bash gremlin-agent \
 && useradd --system --user-group --create-home --home-dir /home/gremlin-helper --shell /bin/bash gremlin-helper \
 && usermod -aG gremlin-work gremlin-agent && usermod -aG gremlin-work gremlin-helper \
 && echo 'gremlin ALL=(ALL:ALL) NOPASSWD: ALL' > /etc/sudoers.d/gremlin && chmod 0440 /etc/sudoers.d/gremlin \
 && echo 'gremlin-agent ALL=(gremlin-helper) NOPASSWD: ALL' > /etc/sudoers.d/gremlin-agent && chmod 0440 /etc/sudoers.d/gremlin-agent \
 && mkdir -p /var/lib/gremlin /var/lib/gremlin-hermes /etc/gremlin \
 && chown gremlin:gremlin /var/lib/gremlin && chown gremlin-agent:gremlin-agent /var/lib/gremlin-hermes && chmod 0700 /var/lib/gremlin && chmod 0711 /var/lib/gremlin-hermes
COPY --from=hermes /opt/python /opt/python
# python3 / pip3 for the gremlin's own work (the Hermes venv is the runtime's, not the agent's).
RUN b="$(ls -d /opt/python/cpython-3.14.*-linux-*/bin | head -1)" \
 && ln -s "$b/python3" /usr/local/bin/python3 && ln -s "$b/python3" /usr/local/bin/python && ln -s "$b/pip3" /usr/local/bin/pip3
COPY --from=hermes /opt/gremlin-runtime /opt/gremlin-runtime
COPY --from=hermes /opt/hermes /opt/hermes
COPY --from=build /app /app
COPY --from=build /opt/camoufox-cache /opt/camoufox-cache
RUN chown -R gremlin:gremlin /opt/camoufox-cache
COPY --from=xmrig /usr/local/bin/xmrig /usr/local/bin/xmrig
ENV NODE_ENV=production \
    XDG_CACHE_HOME=/opt/camoufox-cache \
    GREMLIN_HOME=/var/lib/gremlin GREMLIN_LAUNCH=/etc/gremlin/launch.json \
    HERMES_HOME=/var/lib/gremlin-hermes HERMES_BIN=/opt/hermes/venv/bin/hermes GREMLIN_RUNTIME_DIR=/opt/gremlin-runtime \
    AUTOMATON_DIR=/var/lib/gremlin-hermes \
    GREMLIN_SEPARATE_USERS=1 \
    GREMLIN_RUNTIME="exec node /app/packages/gremlin-mcp/dist/runner/main.js"
WORKDIR /app
VOLUME ["/var/lib/gremlin", "/var/lib/gremlin-hermes"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=120s --retries=3 CMD ["node", "packages/egg/dist/healthcheck.js"]
CMD ["node", "packages/egg/dist/main.js"]
