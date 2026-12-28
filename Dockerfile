FROM node:22-bookworm-slim AS build

WORKDIR /app

COPY package.json ./

RUN apt-get update \
  && apt-get install -y --no-install-recommends build-essential ca-certificates python3 git \
  && rm -rf /var/lib/apt/lists/* \
  && npm install -g "pnpm@$(node -p 'require("./package.json").packageManager.split("@")[1]')"

# Stock `npm install -g @tobilu/qmd@2.9.0` prints the same version and lacks the
# cancel/stdout/VRAM-padding patches. Pin the v2.9.0 tag commit.
COPY docs/patches/qmd-2.9.0-mcp-cancel.patch docs/patches/qmd-2.9.0-stdio-stdout.patch docs/patches/qmd-2.9.0-vram-padding.patch docs/patches/qmd-2.9.0-search-plan.patch docs/patches/qmd-2.9.0-mmap.patch /tmp/qmd-patches/
# Opt in with --build-arg QMD_EXPLICIT_BUILD=true; prepare already builds by default.
ARG QMD_EXPLICIT_BUILD=false
RUN git init /tmp/qmd \
  && git -C /tmp/qmd remote add origin https://github.com/tobi/qmd.git \
  && git -C /tmp/qmd fetch --depth 1 origin aa247d0ee2e5dc3b83e1270714c0f06ca94e2514 \
  && git -C /tmp/qmd checkout --detach FETCH_HEAD \
  && git -C /tmp/qmd apply /tmp/qmd-patches/qmd-2.9.0-stdio-stdout.patch \
  && git -C /tmp/qmd apply /tmp/qmd-patches/qmd-2.9.0-vram-padding.patch \
  && git -C /tmp/qmd apply /tmp/qmd-patches/qmd-2.9.0-mcp-cancel.patch \
    /tmp/qmd-patches/qmd-2.9.0-search-plan.patch /tmp/qmd-patches/qmd-2.9.0-mmap.patch \
  && npm install --prefix /tmp/qmd \
  && mkdir /tmp/qmd-pack \
  && case "$QMD_EXPLICIT_BUILD" in true) npm --prefix /tmp/qmd run build ;; false) ;; *) echo "QMD_EXPLICIT_BUILD must be true or false" >&2; exit 1 ;; esac \
  && npm pack /tmp/qmd --pack-destination /tmp/qmd-pack \
  && npm install -g /tmp/qmd-pack/*.tgz \
  && rm -rf /tmp/qmd /tmp/qmd-pack /tmp/qmd-patches

COPY . .

RUN pnpm install --frozen-lockfile

RUN REMNIC_DOCKER_RUNTIME_BUILD=1 pnpm --filter @remnic/core build \
  && pnpm --filter @remnic/server exec tsup src/index.ts --format esm --target es2022 --platform node --outDir dist \
  && pnpm --filter @remnic/server run verify:bin \
  && CI=true pnpm prune --prod

FROM node:22-bookworm-slim AS runtime

ENV NODE_ENV=production \
  HOME=/data \
  REMNIC_HOME=/data \
  REMNIC_HOST=0.0.0.0 \
  REMNIC_PORT=4318 \
  REMNIC_MEMORY_DIR=/data/memory \
  REMNIC_ADMIN_CONSOLE_ENABLED=true \
  REMNIC_ADMIN_CONSOLE_PUBLIC_DIR=/app/admin-console/public

WORKDIR /app

RUN mkdir -p /data /app \
  && chown -R node:node /data /app

# QMD was installed via npm install -g in the build stage (where python3 is available
# for node-gyp native addons). npm creates a symlink at /usr/local/bin/qmd pointing
# to <package-dir>/bin/qmd. COPY preserves the link destination, so use --link to
# keep the symlink intact and copy the full package tree for resolved requires.
COPY --from=build /usr/local/lib/node_modules/@tobilu /usr/local/lib/node_modules/@tobilu
RUN ln -s /usr/local/lib/node_modules/@tobilu/qmd/bin/qmd /usr/local/bin/qmd

COPY --from=build --chown=node:node /app/package.json /app/pnpm-lock.yaml /app/pnpm-workspace.yaml ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/packages ./packages
COPY --from=build --chown=node:node /app/admin-console ./admin-console

USER node

VOLUME ["/data"]
EXPOSE 4318

HEALTHCHECK --interval=30s --timeout=10s --start-period=20s --retries=5 \
  CMD ["node", "packages/remnic-server/bin/remnic-server.js", "--healthcheck", "--port", "4318"]

CMD ["node", "packages/remnic-server/bin/remnic-server.js", "--host", "0.0.0.0", "--port", "4318"]
