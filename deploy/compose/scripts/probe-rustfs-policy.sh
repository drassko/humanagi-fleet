#!/usr/bin/env bash
# F-20a P1 (design §10, RV7): checks whether RustFS accepts a user whose policy
# allows only map files (t/*/sites/*/maps/*). Throwaway: P4 replaces it with the
# objectstore-provision step and the storage probe in check-isolation.sh.
#
# Run against the dev stack after `pnpm dev` (the bucket must exist):
#   bash deploy/compose/scripts/probe-rustfs-policy.sh
#
# The root keys are read from the objectstore container's own environment and
# passed to the client as RC_HOST_root through a file descriptor: they never
# appear on a command line, in output, or in this script. The probe user and
# its policy are deleted at the end. Prints PASS or FAIL; exit 0 on PASS, 1 on
# FAIL, 2 when the probe itself could not run.
set -euo pipefail
cd "$(dirname "$0")/.."

project=${COMPOSE_PROJECT_NAME:-humanagi}
store="${project}-objectstore-1"
image="rustfs/rc@sha256:2efea3a709947d58b6d501aa62272dad09970de8225664875e7b3f733d558f43" # rc 0.1.40
bucket=humanagi

docker inspect "$store" >/dev/null 2>&1 || { echo "BROKEN: $store is not running; start the dev stack first" >&2; exit 2; }

# The probe itself, run inside the rc container (sh).
probe=$(cat <<'SH'
set -eu
bucket=$1
rnd() { head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'; }
ak="f20aprobe$(rnd 6)"
PROBE_SECRET=$(rnd 20); export PROBE_SECRET
policy="f20a-probe-maps-$(rnd 4)"
cat >/tmp/policy.json <<EOF
{"Version":"2012-10-17","Statement":[{"Effect":"Allow",
 "Action":["s3:GetObject","s3:PutObject","s3:DeleteObject"],
 "Resource":["arn:aws:s3:::${bucket}/t/*/sites/*/maps/*"]}]}
EOF
cleanup() {
  rc -q object remove "root/${bucket}/t/f20a-probe/" --recursive >/dev/null 2>&1 || true
  rc -q admin user rm root "$ak" >/dev/null 2>&1 || true
  rc -q admin policy rm root "$policy" >/dev/null 2>&1 || true
}
trap cleanup EXIT

rc -q admin user add root "$ak" --secret-from-env PROBE_SECRET || { echo "BROKEN: user add refused"; exit 2; }
rc -q admin policy create root "$policy" /tmp/policy.json || { echo "BROKEN: policy create refused"; exit 2; }
rc -q admin policy attach root "$policy" --user "$ak" || { echo "BROKEN: policy attach refused"; exit 2; }
RC_HOST_probe="https://${ak}:${PROBE_SECRET}@objectstore:9000"; export RC_HOST_probe
echo "probe" >/tmp/body

# Objects the probe user must not read or delete, written as root.
for p in robots staging; do
  rc -q put /tmp/body "root/${bucket}/t/f20a-probe/${p}/existing" || { echo "BROKEN: root put failed"; exit 2; }
done

failures=0
# check <expect: ok|denied> <label> <command...>
check() {
  expect=$1; label=$2; shift 2
  if "$@" >/tmp/out 2>&1; then got=ok
  elif grep -qiE 'access ?denied|forbidden|403' /tmp/out; then got=denied
  else got="error: $(head -c 200 /tmp/out | tr '\n' ' ')"; fi
  if [ "$got" = "$expect" ]; then echo "  ok    $label ($got)"; else echo "  WRONG $label: expected $expect, got $got"; failures=$((failures + 1)); fi
}

maps="probe/${bucket}/t/f20a-probe/sites/s1/maps/m1/probe"
check ok "put under maps/" rc -q put /tmp/body "$maps"
check ok "get under maps/" rc -q object show "$maps"
check ok "delete under maps/" rc -q object remove "$maps"
for p in robots staging; do
  check denied "put under ${p}/" rc -q put /tmp/body "probe/${bucket}/t/f20a-probe/${p}/new"
  check denied "get under ${p}/" rc -q object show "probe/${bucket}/t/f20a-probe/${p}/existing"
  check denied "delete under ${p}/" rc -q object remove "probe/${bucket}/t/f20a-probe/${p}/existing"
done
# The denied delete must not have removed anything.
for p in robots staging; do
  rc -q object stat "root/${bucket}/t/f20a-probe/${p}/existing" >/dev/null 2>&1 \
    || { echo "  WRONG ${p}/existing was deleted by the probe user"; failures=$((failures + 1)); }
done

if [ "$failures" -eq 0 ]; then echo "PASS"; exit 0; else echo "FAIL ($failures)"; exit 1; fi
SH
)

rc=0
docker run --rm --network "${project}_internal" \
  --env-file <(docker exec "$store" sh -c 'printf "RC_HOST_root=https://%s:%s@objectstore:9000\n" "$RUSTFS_ACCESS_KEY" "$RUSTFS_SECRET_KEY"') \
  -e SSL_CERT_FILE=/ca/ca.pem -v "$PWD/dev-ca/ca.pem:/ca/ca.pem:ro" \
  --entrypoint sh "$image" -c "$probe" sh "$bucket" || rc=$?
exit "$rc"
