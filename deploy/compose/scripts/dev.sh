#!/usr/bin/env bash
# `pnpm dev`: dev secrets → dev certificates → pull and build images → migrate →
# provision database logins → start → wait until healthy.
set -euo pipefail
cd "$(dirname "$0")/.."
bash scripts/dev-secrets.sh
bash scripts/dev-certs.sh
compose=(docker compose -f docker-compose.yml -f docker-compose.dev.yml)
"${compose[@]}" pull --quiet --ignore-buildable
"${compose[@]}" build api nginx console-dev
# The 120 s budget starts here: image pulls and builds are excluded.
started=$(date +%s)
# Migrations and role provisioning are explicit steps (F-03, T6). Each starts
# postgres and waits for it; a failure stops this script after Compose printed
# the step's output.
"${compose[@]}" run --rm migrate up
"${compose[@]}" run --rm db-provision
"${compose[@]}" up -d
bash scripts/wait-healthy.sh 120 "$started"
port=$(grep '^HTTPS_PORT=' .env | cut -d= -f2)
echo "Dev stack is up: https://localhost:${port}/ (console; Keycloak: https://localhost:${port}/auth/, API: https://localhost:${port}/v1/health). The dev CA certificate is deploy/compose/dev-ca/ca.pem."
