# syntax = docker/dockerfile:1.27

ARG NODE_VERSION=26.13.1-trixie
ARG FFMPEG_IMAGE=mwader/static-ffmpeg:7.1.1

FROM --platform=$TARGETPLATFORM ${FFMPEG_IMAGE} AS ffmpeg

# Install pnpm once on build platform without invalidating when lockfile/package.json changes

FROM --platform=$BUILDPLATFORM node:${NODE_VERSION}-slim AS build-pnpm

RUN --mount=type=bind,source=package.json,target=/tmp/package.json \
	--mount=type=cache,target=/root/.npm,sharing=locked \
	node -e "console.log(JSON.parse(require('node:fs').readFileSync('/tmp/package.json')).packageManager)" | xargs npm install -g

# Install build dependencies (skip native addon compilation since build stages only run JS/TS/Vite)

FROM build-pnpm AS build-deps

WORKDIR /misskey

COPY --link ["pnpm-lock.yaml", "pnpm-workspace.yaml", "package.json", "./"]
COPY --link ["patches", "./patches"]
COPY --link ["packages/backend/package.json", "./packages/backend/"]
COPY --link ["packages/frontend-shared/package.json", "./packages/frontend-shared/"]
COPY --link ["packages/frontend/package.json", "./packages/frontend/"]
COPY --link ["packages/frontend-embed/package.json", "./packages/frontend-embed/"]
COPY --link ["packages/frontend-builder/package.json", "./packages/frontend-builder/"]
COPY --link ["packages/i18n/package.json", "./packages/i18n/"]
COPY --link ["packages/icons-subsetter/package.json", "./packages/icons-subsetter/"]
COPY --link ["packages/sw/package.json", "./packages/sw/"]
COPY --link ["packages/misskey-js/package.json", "./packages/misskey-js/"]
COPY --link ["packages/misskey-reversi/package.json", "./packages/misskey-reversi/"]
COPY --link ["packages/misskey-bubble-game/package.json", "./packages/misskey-bubble-game/"]

ENV NODE_ENV=production

RUN --mount=type=cache,target=/root/.local/share/pnpm/store,sharing=locked \
	--mount=type=cache,target=/root/.cache/pnpm,sharing=locked \
	pnpm i --frozen-lockfile --ignore-scripts --aggregate-output \
	&& pnpm rebuild -r --include-workspace-root esbuild vue-demi v-code-diff

# Build shared workspace packages & root meta

FROM build-deps AS build-shared

COPY --link ["scripts/build-pre.mjs", "./scripts/build-pre.mjs"]
COPY --link ["locales", "./locales"]
COPY --link ["packages/i18n", "./packages/i18n"]
COPY --link ["packages/misskey-js", "./packages/misskey-js"]
COPY --link ["packages/misskey-reversi", "./packages/misskey-reversi"]
COPY --link ["packages/misskey-bubble-game", "./packages/misskey-bubble-game"]

RUN node scripts/build-pre.mjs \
	&& pnpm --filter i18n --filter misskey-js --filter misskey-reversi --filter misskey-bubble-game build

# Build backend bundle & collect external runtime dependencies via AST scan

FROM build-shared AS build-backend

COPY --link ["packages/backend/src", "./packages/backend/src"]
COPY --link ["packages/backend/lib", "./packages/backend/lib"]
COPY --link ["packages/backend/rolldown.config.ts", "packages/backend/tsconfig.json", "packages/backend/ormconfig.js", "./packages/backend/"]
COPY --link ["packages/backend/migration", "./packages/backend/migration"]
COPY --link ["packages/backend/scripts", "./packages/backend/scripts"]
COPY --link ["scripts/start.mjs", "scripts/docker-collect-runtime-deps.mjs", "./scripts/"]

RUN pnpm --filter backend build \
	&& node scripts/docker-collect-runtime-deps.mjs /misskey/runtime-deps.json

# Build frontend, embed, icons, and service worker (runs in parallel with build-backend)

FROM build-shared AS build-frontend

COPY --link ["packages/backend/assets", "./packages/backend/assets"]
COPY --link ["packages/frontend-builder", "./packages/frontend-builder"]
COPY --link ["packages/frontend-shared", "./packages/frontend-shared"]
COPY --link ["packages/icons-subsetter", "./packages/icons-subsetter"]
COPY --link ["packages/frontend", "./packages/frontend"]
COPY --link ["packages/frontend-embed", "./packages/frontend-embed"]
COPY --link ["packages/sw", "./packages/sw"]

RUN pnpm --filter icons-subsetter build \
	&& pnpm --filter frontend build \
	&& pnpm --filter frontend-embed build \
	&& pnpm --filter sw build

# Install production-only backend dependencies for target platform

FROM --platform=$TARGETPLATFORM node:${NODE_VERSION}-slim AS target-deps

ARG TARGETARCH
ARG RE2_DOWNLOAD_MIRROR=""
ENV RE2_DOWNLOAD_MIRROR=${RE2_DOWNLOAD_MIRROR}
ENV NODE_ENV=production

WORKDIR /misskey

RUN --mount=type=bind,source=package.json,target=/tmp/package.json \
	--mount=type=cache,id=npm-${TARGETARCH},target=/root/.npm,sharing=locked \
	node -e "console.log(JSON.parse(require('node:fs').readFileSync('/tmp/package.json')).packageManager)" | xargs npm install -g

COPY --link ["pnpm-lock.yaml", "pnpm-workspace.yaml", "package.json", "./"]
COPY --link ["patches", "./patches"]
COPY --link ["packages/backend/package.json", "./packages/backend/"]
COPY --link ["packages/i18n/package.json", "./packages/i18n/"]
COPY --link ["packages/misskey-js/package.json", "./packages/misskey-js/"]
COPY --link ["packages/misskey-reversi/package.json", "./packages/misskey-reversi/"]

RUN --mount=type=cache,id=pnpm-store-${TARGETARCH},target=/root/.local/share/pnpm/store,sharing=locked \
	--mount=type=cache,id=pnpm-cache-${TARGETARCH},target=/root/.cache/pnpm,sharing=locked \
	pnpm i --prod --frozen-lockfile --filter backend... --aggregate-output \
	&& node -e "const RE2 = require('./packages/backend/node_modules/re2'); if (!new RE2('ok').test('ok')) process.exit(1);"

# Prune target-deps down to transitive closure of truly external runtime dependencies

FROM --platform=$BUILDPLATFORM node:${NODE_VERSION}-slim AS prune-runtime-deps

ARG TARGETARCH

WORKDIR /misskey

COPY --link ["scripts/docker-prune-runtime-deps.mjs", "./scripts/"]
COPY --link --from=build-backend /misskey/runtime-deps.json ./runtime-deps.json
COPY --link --from=target-deps /misskey/packages/backend/package.json ./packages/backend/package.json

RUN --mount=type=bind,from=target-deps,source=/misskey/node_modules,target=/src/node_modules \
	--mount=type=bind,from=target-deps,source=/misskey/packages/backend/node_modules,target=/src/packages/backend/node_modules \
	node scripts/docker-prune-runtime-deps.mjs \
		--src /src \
		--out /runtime \
		--manifest /misskey/runtime-deps.json \
		--package-json /misskey/packages/backend/package.json \
		--target-arch "${TARGETARCH}"

# Minimal production runner image

FROM --platform=$TARGETPLATFORM node:${NODE_VERSION}-slim AS runner

ARG TARGETARCH
ARG UID="991"
ARG GID="991"

RUN --mount=type=cache,id=apt-cache-${TARGETARCH},target=/var/cache/apt,sharing=locked \
	--mount=type=cache,id=apt-lib-${TARGETARCH},target=/var/lib/apt/lists,sharing=locked \
	rm -f /etc/apt/apt.conf.d/docker-clean \
	; echo 'Binary::apt::APT::Keep-Downloaded-Packages "true";' > /etc/apt/apt.conf.d/keep-cache \
	&& apt-get update \
	&& apt-get install -y --no-install-recommends \
	tini curl ca-certificates libjemalloc2 \
	&& ln -s /usr/lib/$(uname -m)-linux-gnu/libjemalloc.so.2 /usr/local/lib/libjemalloc.so \
	&& groupadd -g "${GID}" misskey \
	&& useradd -l -u "${UID}" -g "${GID}" -m -d /misskey misskey \
	&& install -d -o "${UID}" -g "${GID}" /misskey/files /misskey/.config \
	&& find / -type d -path /sys -prune -o -type d -path /proc -prune -o -type f -perm /u+s -ignore_readdir_race -exec chmod u-s {} \; \
	&& find / -type d -path /sys -prune -o -type d -path /proc -prune -o -type f -perm /g+s -ignore_readdir_race -exec chmod g-s {} \;

COPY --link --from=ffmpeg /ffmpeg /ffprobe /usr/local/bin/

USER misskey
WORKDIR /misskey

COPY --link --chown=${UID}:${GID} --from=prune-runtime-deps /runtime/node_modules ./node_modules
COPY --link --chown=${UID}:${GID} --from=prune-runtime-deps /runtime/packages/backend/node_modules ./packages/backend/node_modules
COPY --link --chown=${UID}:${GID} --from=build-frontend /misskey/built ./built
COPY --link --chown=${UID}:${GID} --from=build-backend /misskey/packages/backend/built ./packages/backend/built
COPY --link --chown=${UID}:${GID} ["package.json", "LICENSE", "COPYING", "healthcheck.sh", "./"]
COPY --link --chown=${UID}:${GID} ["scripts/start.mjs", "./scripts/"]
COPY --link --chown=${UID}:${GID} ["packages/backend/package.json", "packages/backend/ormconfig.js", "./packages/backend/"]
COPY --link --chown=${UID}:${GID} ["packages/backend/scripts/check_connect.js", "./packages/backend/scripts/"]
COPY --link --chown=${UID}:${GID} ["packages/backend/migration", "./packages/backend/migration"]
COPY --link --chown=${UID}:${GID} ["packages/backend/assets", "./packages/backend/assets"]
COPY --link --chown=${UID}:${GID} ["packages/frontend/assets", "./packages/frontend/assets"]

ENV LD_PRELOAD=/usr/local/lib/libjemalloc.so
ENV NODE_ENV=production
HEALTHCHECK --interval=5s --retries=20 CMD ["/bin/bash", "/misskey/healthcheck.sh"]
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "scripts/start.mjs", "--migrate"]
