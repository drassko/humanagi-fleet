#!/usr/bin/env bash
# `pnpm --filter @humanagi/api measure:history -- --tenant <name or id> [--prefix HM] [--part main]` (F-14b
# plan item 16). Dev only, on the dev stack (`pnpm dev` first). Synthetic data
# (CLAUDE.md §5.2).
#
# Registers 20 robots <prefix>-001… (HM by default; state rows are
# append-only, so a new load needs new robots) at the site "History
# measurement" of the tenant (dev-fleet.ts), loads a day of history for them (measure-history.ts load, on
# the host), then times the route's read for 12 hours × 20 robots in the
# dev-fleet container: one run to warm, five warm runs, then five cold runs,
# each after restarting PostgreSQL and dropping the Docker VM's file cache.
# Limits: every run at most 1.5 s; the response at most 6 MB. `--part` picks
# the read (measure-history.ts read): main, the first read the limits apply to
# since F14b-R4's fallback; events, the second; all, both in one.
set -euo pipefail
if [ "${1:-}" = "--" ]; then shift; fi
tenant=""
prefix="HM"
part="main"
while [ $# -gt 0 ]; do
  case "$1" in
    --tenant) tenant="${2:-}"; shift 2 ;;
    --prefix) prefix="${2:-}"; shift 2 ;;
    --part) part="${2:-}"; shift 2 ;;
    *) echo "measure-history: unknown argument $1" >&2; exit 2 ;;
  esac
done
[ -n "$tenant" ] || { echo "measure-history: --tenant <name or id> is required" >&2; exit 2; }

root="$(cd "$(dirname "$0")/../../.." && pwd)"
compose_dir="$root/deploy/compose"
cd "$compose_dir"
[ -f .env ] || { echo "measure-history: run 'pnpm dev' first" >&2; exit 1; }
compose=(docker compose -f docker-compose.yml -f docker-compose.dev.yml)
owner="$(id -u):$(id -g)"

"${compose[@]}" build dev-fleet
"${compose[@]}" run --rm -e LINK_OUT_OWNER="$owner" dev-fleet \
  pnpm --filter @humanagi/api exec tsx scripts/dev-fleet.ts \
  --tenant "$tenant" --robots 20 --prefix "$prefix" --site "History measurement"
robots=$(node -e 'const r=require(process.argv[1]);console.log(r.map(x=>x.robotId).join(","))' \
  "$compose_dir/certs/dev-fleet-out/robots.json")

end=$(node -e 'console.log(new Date(Math.floor(Date.now()/3.6e6)*3.6e6).toISOString())')
summary=$(cd "$root" && pnpm --silent --filter @humanagi/api exec tsx scripts/measure-history.ts \
  load --robots "$robots" --end "$end" | tee /dev/stderr | tail -1)
tenant_id=$(node -e 'console.log(JSON.parse(process.argv[1]).tenantId)' "$summary")
site_id=$(node -e 'console.log(JSON.parse(process.argv[1]).siteId)' "$summary")
# 12 hours ending two hours before the end of the loaded day.
from=$(node -e 'console.log(new Date(Date.parse(process.argv[1])-14*3.6e6).toISOString())' "$end")
to=$(node -e 'console.log(new Date(Date.parse(process.argv[1])-2*3.6e6).toISOString())' "$end")

read_runs() {
  "${compose[@]}" run --rm dev-fleet pnpm --silent --filter @humanagi/api exec tsx \
    scripts/measure-history.ts read --tenant "$tenant_id" --site "$site_id" \
    --robots "$robots" --from "$from" --to "$to" --runs "$1" --part "$part"
}

echo "measure-history: warm (the first run warms and is not counted)"
read_runs 6 | tail -5
echo "measure-history: cold"
for i in 1 2 3 4 5; do
  docker restart humanagi-postgres-1 >/dev/null
  until [ "$(docker inspect -f '{{.State.Health.Status}}' humanagi-postgres-1)" = healthy ]; do
    sleep 1
  done
  docker run --rm --privileged --pid=host alpine nsenter -t 1 -m -- \
    sh -c 'sync; echo 3 > /proc/sys/vm/drop_caches'
  read_runs 1
done
# Keycloak's connection pool keeps the connections the restarts closed, and its
# sign-ins fail until it restarts too; the api's and robot-link's pools reconnect.
docker restart humanagi-keycloak-1 >/dev/null
until [ "$(docker inspect -f '{{.State.Health.Status}}' humanagi-keycloak-1)" = healthy ]; do
  sleep 2
done
echo "measure-history: done; Keycloak restarted"
