#!/usr/bin/env bash
# Fails if any migration in db/migrations/ has a non-empty "-- migrate:down" section.
# Migrations are forward-only (ADR-0025): a fix is a new migration, never a rollback.
set -euo pipefail
dir="$(cd "$(dirname "$0")/.." && pwd)/db/migrations"
status=0
for f in "$dir"/*.sql; do
  [ -e "$f" ] || continue
  # dbmate accepts any whitespace (or none) between "--" and "migrate:".
  if awk '/^--[[:space:]]*migrate:down/{down=1; next} /^--[[:space:]]*migrate:/{down=0} down && $0 !~ /^[[:space:]]*(--.*)?$/ {found=1} END{exit !found}' "$f"; then
    echo "Down migration found in ${f#"$dir/"}: migrations are forward-only." >&2
    status=1
  fi
done
[ "$status" -eq 0 ] && echo "Migrations: forward-only check passed."
exit "$status"
