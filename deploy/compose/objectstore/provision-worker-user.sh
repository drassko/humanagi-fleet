#!/bin/sh
# objectstore-provision (F-20a Technical Plan §10, ADR-0051): the worker's own
# storage key, limited to map files. Runs in the rc image (RustFS's CLI) as a
# one-shot step of `pnpm dev`, and of `humanagi install` and `upgrade` (F-29).
#
# Environment: RUSTFS_ACCESS_KEY and RUSTFS_SECRET_KEY (the root keys),
# RUSTFS_WORKER_ACCESS_KEY and RUSTFS_WORKER_SECRET_KEY (the worker's key),
# S3_BUCKET, and SSL_CERT_FILE (the internal CA). No key is ever echoed or put
# on a command line: the root keys reach rc as RC_HOST_root in its environment,
# the worker's secret through --secret-from-env. Running it again changes
# nothing; the worker's secret is set to the current value.
#
# This is the only use of RustFS's admin API; no running service uses it
# (rule 10 holds for the product, ADR-0051).
set -eu

: "${RUSTFS_ACCESS_KEY:?}" "${RUSTFS_SECRET_KEY:?}" "${S3_BUCKET:?}"
: "${RUSTFS_WORKER_ACCESS_KEY:?}" "${RUSTFS_WORKER_SECRET_KEY:?}"
RC_HOST_root="https://${RUSTFS_ACCESS_KEY}:${RUSTFS_SECRET_KEY}@objectstore:9000"
export RC_HOST_root

policy=humanagi-worker-maps
policy_file=/tmp/worker-maps-policy.json

step() {
  label=$1
  shift
  if ! "$@" >/tmp/step.out 2>&1; then
    echo "objectstore-provision: $label failed" >&2
    # rc's messages name the alias and the object, never the keys.
    head -c 400 /tmp/step.out >&2
    echo >&2
    exit 1
  fi
}

sed "s/\${S3_BUCKET}/${S3_BUCKET}/" /provision/worker-maps-policy.json >"$policy_file"

step "bucket create" rc -q bucket create "root/${S3_BUCKET}" --ignore-existing
# Adding an existing user sets its secret to the given one.
step "user add" rc -q admin user add root "$RUSTFS_WORKER_ACCESS_KEY" \
  --secret-from-env RUSTFS_WORKER_SECRET_KEY
# Creating an existing policy replaces its document.
step "policy create" rc -q admin policy create root "$policy" "$policy_file"
if ! rc -q admin policy attach root "$policy" --user "$RUSTFS_WORKER_ACCESS_KEY" >/tmp/step.out 2>&1; then
  # Attaching a policy the user already has is refused; that is the wanted state.
  step "user info" rc admin user info root "$RUSTFS_WORKER_ACCESS_KEY" --json
  if ! grep -q "$policy" /tmp/step.out; then
    echo "objectstore-provision: policy attach failed" >&2
    exit 1
  fi
fi
echo "objectstore-provision: worker user ready"
