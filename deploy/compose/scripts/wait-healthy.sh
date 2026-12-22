#!/usr/bin/env bash
# Waits until every long-running service is healthy; fails after the timeout
# (default 120 s, measured from the start time passed as $2, normally just before
# `docker compose up`), naming what is not healthy.
set -euo pipefail
cd "$(dirname "$0")/.."
timeout=${1:-120}
start=${2:-$(date +%s)}
services=(postgres objectstore keycloak nginx api robot-link ingest worker console-dev)
compose=(docker compose -f docker-compose.yml -f docker-compose.dev.yml)
while :; do
  unhealthy=()
  for s in "${services[@]}"; do
    id=$("${compose[@]}" ps -q "$s")
    state=$([ -n "$id" ] && docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$id" || echo missing)
    [ "$state" = healthy ] || unhealthy+=("$s:$state")
  done
  elapsed=$(( $(date +%s) - start ))
  if [ ${#unhealthy[@]} -eq 0 ]; then
    echo "wait-healthy: all services healthy after ${elapsed}s."
    exit 0
  fi
  if [ "$elapsed" -ge "$timeout" ]; then
    echo "wait-healthy: not healthy after ${timeout}s: ${unhealthy[*]}" >&2
    for entry in "${unhealthy[@]}"; do
      s=${entry%%:*}
      echo "--- last 20 log lines of $s ---" >&2
      "${compose[@]}" logs --no-color --tail 20 "$s" >&2 || true
      if "${compose[@]}" logs --no-color "$s" 2>/dev/null | grep -qiE 'password authentication failed|invalid_grant|authentication failed'; then
        echo "Credentials in deploy/compose/.env do not match the existing volumes: run \`pnpm dev:down -v\` to reset them (this deletes local dev data)." >&2
      fi
    done
    exit 1
  fi
  sleep 3
done
