# Standalone image, built from a checkout of this repo alone (CI, flect deploy):
#   docker build --platform linux/amd64 -t org-service:<tag> .
#
# The package.json files name their @baseworks/* siblings as `workspace:*` (the
# private monorepo). The builder rewrites them to their published npm versions
# (.github/scripts/standalone-deps.mjs) and builds the client in clients/ts
# first, so the service bundles the client of this same commit. tsup bundles
# the @baseworks/* deps into dist (see tsup.config.ts noExternal), so the runtime
# is just node + dist. Local dev uses the shared plane image (Dockerfile.workspace).

# node:22.24.0-alpine (node:22-alpine on 2026-12-11); Dependabot (docker) keeps the digest current.
FROM node:22.24.0-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498 AS builder
WORKDIR /app
# npm 10 (Node 22's) crashes on the overrides standalone-deps.mjs writes
# ("Cannot read properties of null (reading 'edgesOut')"); npm 11 does not.
RUN npm install -g npm@11.21.3 --no-audit --no-fund

COPY .github/scripts/standalone-deps.mjs ./.github/scripts/
COPY clients/ts ./clients/ts
RUN cd clients/ts \
 && node ../../.github/scripts/standalone-deps.mjs package.json \
 && npm install --no-audit --no-fund \
 && npm run build

COPY package.json ./
RUN node .github/scripts/standalone-deps.mjs package.json --local @baseworks/org=./clients/ts \
 && npm install --no-audit --no-fund

COPY tsconfig.json tsup.config.ts ./
COPY openapi.yaml ./
COPY src ./src
# tsup alone: `npm run build` runs the test suite first, which needs a foldbase binary.
RUN npx tsup

# Native/CJS externals kept out of the bundle, loaded only if a binding asks for
# them (ioredis for a redis:// kv). Installed here so the runtime needs no npm.
RUN mkdir /runtime \
 && cd /runtime \
 && echo '{"type":"module","private":true}' > package.json \
 && npm install --no-audit --no-fund --omit=dev @libsql/client@^0.14.0 ioredis@^5.0.0


# node:22.24.0-alpine (node:22-alpine on 2026-12-11)
FROM node:22.24.0-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498
LABEL org.opencontainers.image.source="https://github.com/dotlabshq/org-service" \
      org.opencontainers.image.description="org-service: the baseworks organizations, membership and the PDP capability"

# No package managers at runtime: npm, npx, corepack and yarn come with the base image.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-* \
 && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg \
 && adduser -S -u 1001 svc

WORKDIR /app
COPY --from=builder /runtime/package.json /runtime/package-lock.json ./
COPY --from=builder /runtime/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
# Served at /openapi.yaml and read for the version in /.well-known/service.
COPY --from=builder /app/openapi.yaml /app/package.json ./

ENV NODE_ENV=production
ENV PORT=3000
EXPOSE 3000
USER svc

CMD ["node", "dist/index.js"]

# Where a realm's gateway publishes this service (workspace ADR 0014): Traefik's docker
# provider reads these from the container, so a compose file needs no route file. A
# router with no entry point is on every entry; `internal` is the entry that is not
# published. A deployment changes a path by setting the same label on the container.
LABEL traefik.enable="true" \
      traefik.http.services.bw-org.loadbalancer.server.port="3000" \
      traefik.http.routers.bw-org-pages.rule="PathPrefix(`/org`)" \
      traefik.http.routers.bw-org-pages.service="bw-org" \
      traefik.http.routers.bw-org-pages.middlewares="bw-org-pages-strip,bw-org-pages-to" \
      traefik.http.middlewares.bw-org-pages-strip.stripprefix.prefixes="/org" \
      traefik.http.middlewares.bw-org-pages-to.addprefix.prefix="/ui" \
      traefik.http.routers.bw-org-api.rule="PathPrefix(`/v1/org`)" \
      traefik.http.routers.bw-org-api.service="bw-org" \
      traefik.http.routers.bw-org-api.middlewares="bw-org-api-strip,bw-org-api-to" \
      traefik.http.middlewares.bw-org-api-strip.stripprefix.prefixes="/v1/org" \
      traefik.http.middlewares.bw-org-api-to.addprefix.prefix="/api" \
      traefik.http.routers.bw-org-internal.rule="PathPrefix(`/_/org`)" \
      traefik.http.routers.bw-org-internal.entrypoints="internal" \
      traefik.http.routers.bw-org-internal.service="bw-org" \
      traefik.http.routers.bw-org-internal.middlewares="bw-org-internal-strip,bw-org-internal-to" \
      traefik.http.middlewares.bw-org-internal-strip.stripprefix.prefixes="/_/org" \
      traefik.http.middlewares.bw-org-internal-to.addprefix.prefix="/_"
