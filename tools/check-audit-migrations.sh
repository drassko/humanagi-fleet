#!/usr/bin/env bash
# Fails if a migration later than the audit-log migration touches the audit tables or
# functions (app.audit_* or app.platform_audit_*) on a line without the marker
# "-- audit-reviewed: <reason>". Changes to the audit log need a deliberate review (F-05, ADR-0035).
# Only schema-qualified names are caught; F-05's migrations always qualify them.
# Usage: check-audit-migrations.sh [migrations-dir]   (default: db/migrations)
set -euo pipefail
dir="${1:-$(cd "$(dirname "$0")/.." && pwd)/db/migrations}"
baseline="20261214000000"
status=0
for f in "$dir"/*.sql; do
  [ -e "$f" ] || continue
  name="$(basename "$f")"
  stamp="${name%%_*}"
  # Only migrations after the audit-log migration; the audit-log migration itself is the baseline.
  [[ "$stamp" =~ ^[0-9]+$ ]] || continue
  [ "$stamp" \> "$baseline" ] || continue
  while IFS= read -r hit; do
    echo "Unreviewed audit change in $name:${hit%%:*}: add '-- audit-reviewed: <reason>' to the line." >&2
    status=1
  done < <(grep -nE 'app\.(platform_)?audit_' "$f" | grep -vE -- '--[[:space:]]*audit-reviewed:[[:space:]]*[^[:space:]]' || true)
done
[ "$status" -eq 0 ] && echo "Migrations: audit-change check passed."
exit "$status"
