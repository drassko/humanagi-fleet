# syntax=docker/dockerfile:1
# The nginx image (F-02). Build context: the repository root.
#   dev      plain Nginx; the dev override mounts the configuration from the
#            repository and proxies the console to console-dev (Vite), so
#            `pnpm dev` never builds the console in Docker. First, so building
#            this target skips the others.
#   build    the console's production files (pnpm, Vite)
#   runtime  the default: Nginx with the console's files and the production
#            configuration baked in

FROM nginx:1.30.9-alpine AS dev

FROM node:24.11.1-alpine AS build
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
RUN pnpm install --frozen-lockfile --filter "@humanagi/console..." \
 && pnpm --filter @humanagi/console build \
 && rm -rf apps/console/dist/.vite

FROM nginx:1.30.9-alpine AS runtime
# Only HTTPS_PORT, KEYCLOAK_LOGIN_RATE_PER_MIN, ROBOT_HOSTNAME_NAME and MAP_MAX_PCD_BYTES are
# substituted in the template, as in Compose, so the image run alone (CI's console-image job)
# behaves the same.
ENV NGINX_ENVSUBST_FILTER=^(HTTPS_PORT|KEYCLOAK_LOGIN_RATE_PER_MIN|ROBOT_HOSTNAME_NAME|MAP_MAX_PCD_BYTES)$
# The largest map point cloud a signed upload accepts, in bytes (F-13 §6); Compose may override it.
ENV MAP_MAX_PCD_BYTES=67108864
# The robot hostname (F-07, ADR-0042); Compose sets it from .env.
ENV ROBOT_HOSTNAME_NAME=robots.localhost
# Keycloak's sign-in form posts per minute per client IP (F-04 §12); Compose may override it.
ENV KEYCLOAK_LOGIN_RATE_PER_MIN=30
COPY --from=build /repo/apps/console/dist /usr/share/nginx/html
COPY deploy/compose/nginx/default.conf.template /etc/nginx/templates/default.conf.template
COPY deploy/compose/nginx/includes/console.conf deploy/compose/nginx/includes/console-headers.conf deploy/compose/nginx/includes/files-headers.conf /etc/nginx/humanagi/
