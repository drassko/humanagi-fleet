#!/usr/bin/env bash
# `pnpm dev`: dev secrets → dev certificates → pull images → start → wait until healthy.
set -euo pipefail
cd "$(dirname "$0")/.."
bash scripts/dev-secrets.sh
bash scripts/dev-certs.sh
compose=(docker compose -f docker-compose.yml -f docker-compose.dev.yml)
"${compose[@]}" pull --quiet
started=$(date +%s)  # the 120 s budget starts at `up` (image pulls excluded)
"${compose[@]}" up -d
bash scripts/wait-healthy.sh 120 "$started"
port=$(grep '^HTTPS_PORT=' .env | cut -d= -f2)
echo "Dev stack is up: https://localhost:${port}/ (Keycloak: https://localhost:${port}/auth/). The dev CA certificate is deploy/compose/dev-ca/ca.pem."
