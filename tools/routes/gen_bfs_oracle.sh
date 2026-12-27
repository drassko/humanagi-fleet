#!/usr/bin/env bash
# Regenerates the BFS oracle fixtures (F-16 plan item 17): compiles the legacy
# path_finder.cpp unmodified with the stub header, runs it on sites A and C, and
# writes packages/shared/fixtures/routes/bfs-site-{a,c}.json. Run by hand when the
# inputs change; needs g++ (C++17) and python3.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
g++ -std=c++17 -O2 -I "$root/tools/routes/stub" \
  "$root/docs/inputs/edge-navigation/src/src/navigation/path_finder.cpp" \
  "$root/tools/routes/bfs_oracle.cpp" -o "$work/oracle"
for site in a c; do
  python3 - "$root/packages/shared/fixtures/maps/site-$site/graph.json" > "$work/graph-$site.txt" <<'PY'
import json, sys
for n in json.load(open(sys.argv[1]))["graph"]:
    print(" ".join(str(x) for x in [n["id"], *n["neighbors"]]))
PY
  "$work/oracle" < "$work/graph-$site.txt" 2> "$work/paths-$site.txt" > /dev/null
  python3 - "$work/paths-$site.txt" "$site" > "$root/packages/shared/fixtures/routes/bfs-site-$site.json" <<'PY'
import json, sys
paths = {}
for line in open(sys.argv[1]):
    parts = [int(x) for x in line.split()]
    paths[f"{parts[0]}>{parts[1]}"] = parts[2:]
print(json.dumps({"source": f"site {sys.argv[2].upper()}: legacy path_finder.cpp findPathBFS, every ordered pair",
                  "paths": paths}, separators=(",", ":"), sort_keys=True))
PY
done
echo "wrote bfs-site-a.json and bfs-site-c.json"
