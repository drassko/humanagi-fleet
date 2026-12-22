# syntax=docker/dockerfile:1
# The api image (F-03). Build context: the repository root.
#   install  workspace dependencies for @humanagi/api and what it depends on
#   test     database tests (api-test, `pnpm test:db`), run on the internal network
#   link-test  robot-link's stack tests (robot-link-test, `pnpm test:link`, F-08)
#   ingest-test  ingest's stack tests (ingest-test, `pnpm test:ingest`, F-12)
#   deploy   production dependencies only, with @humanagi/shared copied in
#   runtime  the api service: TypeScript source run through tsx (no compile step)

FROM node:24.11.1-alpine AS install
# pnpm is fetched once at build time, where the build has network access; the
# containers run on the internal network, which has no route out (ADR-0028).
ENV COREPACK_HOME=/opt/corepack \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable \
 && corepack prepare pnpm@10.25.0 --activate \
 && chmod -R a+rX /opt/corepack
WORKDIR /repo
RUN chown node:node /repo
USER node
COPY --chown=node:node . .
RUN pnpm install --frozen-lockfile --filter "@humanagi/api..."

FROM install AS test
ENV COREPACK_ENABLE_NETWORK=0
CMD ["pnpm", "--filter", "@humanagi/api", "run", "test:db"]

# The link stack tests (F-08, `pnpm test:link`): as root, with the Docker CLI,
# because they restart robot-link and stop PostgreSQL through the mounted Docker
# socket. Dev and CI only (tools profile; ADR-0045's test-only exception).
FROM install AS link-test
USER root
RUN apk add --no-cache docker-cli
ENV COREPACK_ENABLE_NETWORK=0
CMD ["pnpm", "--filter", "@humanagi/api", "run", "test:link"]

# The ingest stack tests (F-12 plan P4, `pnpm test:ingest`): as link-test, with
# the Docker CLI, because they restart ingest and stop PostgreSQL.
FROM install AS ingest-test
USER root
RUN apk add --no-cache docker-cli
ENV COREPACK_ENABLE_NETWORK=0
CMD ["pnpm", "--filter", "@humanagi/api", "run", "test:ingest"]

# The worker stack tests (F-20a item 57): root, with the Docker CLI, so the
# tests can stop and start the worker through the mounted Docker socket.
FROM install AS worker-test
USER root
RUN apk add --no-cache docker-cli
ENV COREPACK_ENABLE_NETWORK=0
CMD ["pnpm", "--filter", "@humanagi/api", "run", "test:worker"]

# The map import stack tests (F-13 plan P4): the browser's calls through Nginx.
FROM install AS maps-test
ENV COREPACK_ENABLE_NETWORK=0
CMD ["pnpm", "--filter", "@humanagi/api", "run", "test:maps"]

FROM install AS deploy
# --legacy: pnpm 10's default deploy needs injectWorkspacePackages, which would
# also stop local edits to packages/shared from reaching services/api in dev.
RUN pnpm --filter @humanagi/api deploy --prod --legacy /tmp/out

FROM node:24.11.1-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
# Owned by root and read-only for the node user that runs the service.
# package.json "files" limits this to src (without tests) and healthcheck.mjs.
COPY --from=deploy --chown=root:root /tmp/out /app
# The audit anchor files (F-05): owned by node, so a new named volume mounted
# here inherits that owner.
RUN mkdir -p /var/lib/humanagi/audit-anchors \
 && chown node:node /var/lib/humanagi/audit-anchors \
 && chmod 0750 /var/lib/humanagi/audit-anchors
USER node
EXPOSE 8443
CMD ["node", "--import", "tsx", "src/index.ts"]
