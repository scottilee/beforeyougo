FROM node:26.12.0-alpine AS development-dependencies-env
COPY . /app
WORKDIR /app
RUN npm ci

FROM node:26.12.0-alpine AS build-env
COPY . /app/
COPY --from=development-dependencies-env /app/node_modules /app/node_modules
WORKDIR /app
RUN npm run build

# Production deps are installed on Debian (glibc) to MATCH the runtime base below,
# so native modules (@statsig/statsig-node-core) are the glibc build the runtime
# can actually load. The dev/build stages above stay on Alpine (musl) — they only
# run the TypeScript/Vite build, which is pure JS.
FROM node:26.12.0-bookworm-slim AS production-dependencies-env
COPY ./package.json package-lock.json /app/
WORKDIR /app
RUN npm ci --omit=dev

# ── Runtime ──
# Debian (not Alpine) because sqitch — the migration tool — is not packaged for
# Alpine. Installing it here lets the container apply its own migrations on
# startup with the SAME sqitch the dev `db:deploy` uses, instead of a bespoke
# prod-only migrator.
FROM node:26.12.0-bookworm-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
       sqitch libdbd-pg-perl postgresql-client wget \
  && rm -rf /var/lib/apt/lists/*
COPY ./package.json package-lock.json /app/
COPY ./instrument.mjs ./instrument.server.mjs /app/
COPY ./scripts /app/scripts
COPY ./sqitch /app/sqitch
COPY --from=production-dependencies-env /app/node_modules /app/node_modules
COPY --from=build-env /app/build /app/build
WORKDIR /app
RUN chmod +x /app/scripts/docker-entrypoint.sh
# The CMD below runs node directly (not `npm start`), so nothing sets NODE_ENV for
# us. The production guards key on it: db.server.ts fails fast without a
# DATABASE_URL, and notify/email.server.ts refuses to boot with the console
# transport — so a prod deploy MUST set NOTIFY_EMAIL_TRANSPORT (or the shared
# NOTIFY_TRANSPORT) to maileroo plus MAILEROO_API_KEY and EMAIL_FROM (see the Notifications section of
# .env.example). Without this line both guards are silently inert in the container.
ENV NODE_ENV=production
# Commit hash stamped into the Prometheus build_info metric so dashboards can
# align metric shifts with deploys. Pass at build time:
#   docker build --build-arg COMMIT_SHA=$(git rev-parse HEAD) .
# Falls back to "unknown" in metrics.server.ts when unset (.git is dockerignored,
# so the image can't compute it itself — the CI pipeline supplies it).
ARG COMMIT_SHA=
ENV COMMIT_SHA=${COMMIT_SHA}
# Drop root: run as the unprivileged `node` user baked into the base image
# (SECURITY.md item 7). The app only reads these files, so root ownership from
# the COPYs above is fine.
USER node
# start-period covers migration time before the server begins listening.
HEALTHCHECK --interval=30s --timeout=3s --start-period=30s --retries=3 \
  CMD wget -qO- http://localhost:3000/healthz || exit 1
# Entrypoint applies DB migrations (fail-closed), then execs the CMD server below.
ENTRYPOINT ["/app/scripts/docker-entrypoint.sh"]
# Invoke node directly — no `npm run` wrapper between the init process and Node,
# so SIGTERM/SIGINT reach the server for a clean shutdown. Mirrors `start` in
# package.json (env file + both OTEL/Sentry preloads).
CMD ["node", "--env-file-if-exists=.env", "--import", "./instrument.mjs", "--import", "./instrument.server.mjs", "--import", "./scripts/trust-proxy.mjs", "node_modules/.bin/react-router-serve", "./build/server/index.js"]
