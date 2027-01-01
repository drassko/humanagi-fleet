#!/usr/bin/env bash
# `pnpm dev:fleet -- --tenant <name or id> [--scene <file> | --robots <n> [--kits]] [--site <name>] [--prefix <p>] [--uploads]`
# (F-10, Technical Plan §11). Registers the dev fleet's robots in the
# tools-profile dev-fleet container, then runs them with robot-sim's --fleet
# mode on the host against robot-link. Dev only; Ctrl-C stops the robots.
# A --scene path is read inside the container: give one under the repository
# (the image is rebuilt from it first). --robots registers idle robots and
# starts none (the end-to-end tests run their own).
# While the robots run, lines typed here change them without a restart
# (F-43): type "help" (packages/robot-sim/README.md, "The dev fleet and its scripts").
# --uploads (F-12, off by default) lets the scene's upload steps send their
# captures to ingest; only robots with a sensor kit can upload.
# F-14a: import packages/shared/fixtures/maps/site-a into the "Dev fleet" site
# on the Maps page once; from then on navigating robots walk its graph.
set -euo pipefail
# pnpm passes the "--" that separates its own options through.
if [ "${1:-}" = "--" ]; then shift; fi
root="$(cd "$(dirname "$0")/../../.." && pwd)"
compose_dir="$root/deploy/compose"
cd "$compose_dir"
[ -f .env ] || { echo "pnpm dev:fleet: run 'pnpm dev' first" >&2; exit 1; }
# Only these non-secret settings are read from .env.
link_port=$(grep '^ROBOT_LINK_PORT=' .env | cut -d= -f2 || true)
link_port=${link_port:-9443}
ingest_port=$(grep '^INGEST_PORT=' .env | cut -d= -f2 || true)
ingest_port=${ingest_port:-9444}

# The container's TLS client folder (dev-certs.sh issues it; older dev
# folders predate it).
if [ ! -f certs/dev-fleet/ca.pem ]; then
  mkdir -p certs/dev-fleet
  cp certs/robot-link-test/ca.pem certs/dev-fleet/ca.pem
fi
mkdir -p certs/dev-fleet-out

scene=""
robots_only=false
uploads=false
args=("$@")
# --uploads is robot-sim's; dev-fleet.ts's strict parser refuses it.
register=()
for ((i = 0; i < ${#args[@]}; i++)); do
  case "${args[$i]}" in
    --scene) scene="${args[$((i + 1))]:-}" ;;
    --robots) robots_only=true ;;
    --uploads) uploads=true; continue ;;
  esac
  register+=("${args[$i]}")
done
upload_args=()
if [ "$uploads" = true ]; then
  upload_args=(--uploads --ingest "localhost:$ingest_port")
fi

compose=(docker compose -f docker-compose.yml -f docker-compose.dev.yml)
"${compose[@]}" build dev-fleet
LINK_OUT_OWNER="$(id -u):$(id -g)" "${compose[@]}" run --rm \
  -e LINK_OUT_OWNER="$(id -u):$(id -g)" dev-fleet \
  pnpm --filter @humanagi/api exec tsx scripts/dev-fleet.ts ${register[@]+"${register[@]}"}

if [ "$robots_only" = true ]; then
  echo "pnpm dev:fleet: robots registered; files in deploy/compose/certs/dev-fleet-out"
  exit 0
fi
scene_file="${scene:-packages/robot-sim/fixtures/synthetic/dev-fleet/dev-fleet.json}"
case "$scene_file" in
  /*) ;;
  *) scene_file="$root/$scene_file" ;;
esac
# F-14a: when the site's current Map is fixture site A, dev-fleet.ts wrote
# map.json with its version; navigating robots then walk its real graph.
map_args=()
map_file="$compose_dir/certs/dev-fleet-out/map.json"
if [ -f "$map_file" ]; then
  map_version=$(sed -n 's/.*"version":[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$map_file")
  if [ -n "$map_version" ]; then
    map_args=(--graph "$root/packages/shared/fixtures/maps/site-a/graph.json" --map-version "$map_version")
  fi
fi
# F-18a: robots take deliveries (route dispatch) when the dev signing key
# exists: they hold its public half, report dev-fleet.ts's registry.json and
# fetch files from ingest.
delivery_args=()
if [ -f "$compose_dir/certs/api-signing/signing-key.pub" ]; then
  delivery_args=(--signing-key "$compose_dir/certs/api-signing/signing-key.pub")
  if [ -f "$compose_dir/certs/dev-fleet-out/registry.json" ]; then
    delivery_args+=(--registry "$compose_dir/certs/dev-fleet-out/registry.json")
  fi
  if [ "$uploads" != true ]; then
    delivery_args+=(--ingest "localhost:$ingest_port")
  fi
fi
cd "$root"
exec pnpm --filter @humanagi/robot-sim exec tsx src/cli.ts \
  --fleet "$scene_file" \
  --target "localhost:$link_port" \
  --certs "$compose_dir/certs/dev-fleet-out" \
  ${upload_args[@]+"${upload_args[@]}"} \
  ${map_args[@]+"${map_args[@]}"} \
  ${delivery_args[@]+"${delivery_args[@]}"}
