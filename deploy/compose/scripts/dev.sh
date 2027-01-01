#!/usr/bin/env bash
# `pnpm dev`: dev secrets → dev certificates and robot CA → pull and build images → migrate →
# provision database logins → start → wait until healthy → apply the Keycloak realm.
set -euo pipefail
cd "$(dirname "$0")/.."
bash scripts/dev-secrets.sh
bash scripts/dev-certs.sh
# The development robot CA (F-07): Nginx's robot hostname certificate and the
# signer's intermediate for api. Needs OpenSSL 3 (macOS: brew install openssl@3).
robot_hostname=$(grep '^ROBOT_HOSTNAME_NAME=' .env | cut -d= -f2)
bash scripts/dev-robot-ca.sh init
bash scripts/dev-robot-ca.sh nginx "$robot_hostname"
bash scripts/dev-robot-ca.sh api
# robot-link's and ingest's robot-facing certificates and the isolation
# probe's client (F-08, F-12).
bash scripts/dev-robot-ca.sh robot-link "$robot_hostname"
bash scripts/dev-robot-ca.sh ingest "$robot_hostname"
bash scripts/dev-robot-ca.sh probe-client
# The platform signing key api signs delivery offers with (F-18a).
bash scripts/dev-signing-key.sh
compose=(docker compose -f docker-compose.yml -f docker-compose.dev.yml)
"${compose[@]}" pull --quiet --ignore-buildable
"${compose[@]}" build api robot-link ingest worker nginx console-dev
# The 120 s budget starts here: image pulls and builds are excluded.
started=$(date +%s)
# Migrations and role provisioning are explicit steps (F-03, T6). Each starts
# postgres and waits for it; a failure stops this script after Compose printed
# the step's output.
"${compose[@]}" run --rm migrate up
"${compose[@]}" run --rm db-provision
# The worker's storage key (F-20a §10): before `up`, so the worker has it when it starts.
"${compose[@]}" run --rm objectstore-provision
"${compose[@]}" up -d
bash scripts/wait-healthy.sh 120 "$started"
# The realm script (F-04, Technical Plan §7). Exit 3: the volumes hold the old
# dev seed realm, which the Admin API cannot convert.
rc=0
"${compose[@]}" run --rm realm-provision || rc=$?
if [ "$rc" -eq 3 ]; then
  echo "pnpm dev: the dev volumes hold the old seed realm. Reset them with 'pnpm dev:down -v', then run 'pnpm dev' again." >&2
  exit 1
elif [ "$rc" -ne 0 ]; then
  echo "pnpm dev: realm-provision failed (exit $rc)." >&2
  exit "$rc"
fi
# The launch sensor descriptors (F-11, Technical Plan §5). All-or-nothing; a
# refusal stops here with the reason (the F-29 upgrade does the same).
rc=0
"${compose[@]}" run --rm -T provision catalogue:import || rc=$?
if [ "$rc" -ne 0 ]; then
  echo "pnpm dev: catalogue:import failed (exit $rc)." >&2
  exit "$rc"
fi
port=$(grep '^HTTPS_PORT=' .env | cut -d= -f2)
echo "Dev stack is up: https://localhost:${port}/ (console; Keycloak: https://localhost:${port}/auth/, API: https://localhost:${port}/v1/health). The dev CA certificate is deploy/compose/dev-ca/ca.pem."
