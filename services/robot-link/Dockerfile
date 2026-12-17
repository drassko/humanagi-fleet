# syntax=docker/dockerfile:1
# The robot-link image (F-08). Build context: the repository root.
#   install  workspace dependencies for @humanagi/robot-link and what it depends on
#   deploy   production dependencies only, with the workspace packages copied in
#   runtime  the robot-link service: TypeScript source run through tsx

FROM node:24.11.1-alpine AS install
# pnpm is fetched once at build time, where the build has network access; the
# containers run on networks with no route out (ADR-0028).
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
RUN pnpm install --frozen-lockfile --filter "@humanagi/robot-link..."

FROM install AS deploy
RUN pnpm --filter @humanagi/robot-link deploy --prod --legacy /tmp/out

FROM node:24.11.1-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
# Owned by root and read-only for the node user that runs the service.
# package.json "files" limits this to src (without tests) and healthcheck.mjs.
COPY --from=deploy --chown=root:root /tmp/out /app
USER node
EXPOSE 8443
CMD ["node", "--import", "tsx", "src/main.ts"]
