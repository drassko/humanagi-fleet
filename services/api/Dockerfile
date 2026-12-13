# syntax=docker/dockerfile:1
# The api image (F-03). Build context: the repository root.
#   install  workspace dependencies for @humanagi/api and what it depends on
#   test     database tests (api-test, `pnpm test:db`), run on the internal network
# The deploy and runtime stages are added with the api service (F-03 phase 4).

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
