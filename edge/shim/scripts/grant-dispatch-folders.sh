#!/usr/bin/env bash
# F-18a (design §8, F18a-D15): the folder permissions mission delivery needs on
# a robot. F-42's install.sh calls this; it is idempotent.
#
#   - the agent's mission folder (SYNC_MISSIONS_DIR in agent.env): group
#     `humanagi-missions`, with `humanagi-shim` in it, group write and the
#     set-group-ID bit. The robot's own files keep their owner and mode; the
#     shim writes, renames and deletes only its own `humanagi-` files.
#   - the graph folder (GRAPHS_DIR, /var/lib/humanagi-graphs): owned by
#     `humanagi-shim`, mode 755, so the navigation stack's user reads it. It is
#     outside the shim's mode-700 state folder.
#   - read access for `humanagi-shim` to the map registry folder
#     (/home/unitree/map_registry), which it reads and never writes.
#
# Usage: grant-dispatch-folders.sh [--check] [--prefix <dir>] [--agent-env <file>]
#   --check    reports what would change, changes nothing; exit 1 if anything would
#   --prefix   a root to work under (tests); ownership is then left as it is
set -euo pipefail

check=false
prefix=""
agent_env="/home/unitree/edge/edge_comms_agent/agent.env"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --check) check=true ;;
    --prefix) prefix="$2"; shift ;;
    --agent-env) agent_env="$2"; shift ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done

missions=/home/unitree/missions
if [[ -f "$prefix$agent_env" ]]; then
  from_env=$(grep -E '^SYNC_MISSIONS_DIR=' "$prefix$agent_env" | tail -n1 | cut -d= -f2- || true)
  [[ -n "$from_env" ]] && missions="$from_env"
fi
graphs=/var/lib/humanagi-graphs
registry=/home/unitree/map_registry
owners=true
[[ -n "$prefix" ]] && owners=false

pending=0
note() { echo "$1"; pending=1; }

# The octal mode without leading zeros (GNU stat on the robots; BSD stat elsewhere).
mode_of() {
  local m
  m=$(stat -c '%a' "$1" 2>/dev/null || stat -f '%Mp%Lp' "$1")
  printf '%o' "$((8#$m))"
}

# The graph folder.
if [[ ! -d "$prefix$graphs" ]]; then
  note "create $graphs (755)"
  $check || mkdir -p "$prefix$graphs"
fi
if [[ -d "$prefix$graphs" && "$(mode_of "$prefix$graphs")" != "755" ]]; then
  note "chmod 755 $graphs"
  $check || chmod 755 "$prefix$graphs"
fi
if $owners && ! $check; then
  chown humanagi-shim:humanagi-shim "$graphs"
fi

# The mission folder: group write and set-group-ID for humanagi-missions.
if [[ -d "$prefix$missions" ]]; then
  mode=$(mode_of "$prefix$missions")
  if [[ "$mode" != 2775 && "$mode" != 2770 ]]; then
    note "chmod g+ws $missions"
    $check || chmod g+ws "$prefix$missions"
  fi
  if $owners && ! $check; then
    getent group humanagi-missions >/dev/null || groupadd --system humanagi-missions
    usermod -a -G humanagi-missions humanagi-shim
    chgrp humanagi-missions "$missions"
  fi
else
  echo "the mission folder $missions does not exist; nothing to grant there" >&2
fi

# The map registry: read access only.
if [[ -d "$prefix$registry" ]] && $owners && ! $check; then
  setfacl -m u:humanagi-shim:rx "$registry" 2>/dev/null || chmod o+rx "$registry"
  [[ -f "$registry/maps.json" ]] && { setfacl -m u:humanagi-shim:r "$registry/maps.json" 2>/dev/null || chmod o+r "$registry/maps.json"; }
fi

if $check; then exit "$pending"; fi
echo "dispatch folders ready: $missions, $graphs"
