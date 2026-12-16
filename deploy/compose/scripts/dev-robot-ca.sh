#!/usr/bin/env bash
# Development robot CA (F-06): DEV AND CI ONLY. It mirrors ADR-0027 without its
# offline root: one CA that signs robot client certificates and the robot-facing
# server certificates (ADR-0041 amends ADR-0027). It is separate from the
# internal service CA in deploy/compose/dev-ca (ADR-0030). F-07 replaces it with
# real enrollment; delete this script then.
#
# Usage: dev-robot-ca.sh [--out <dir>] <subcommand> [args]
#   init                          create ca.pem and ca.key if absent
#   robot <tenant-uuid> <robot-uuid>
#                                 robots/<robot-uuid>/cert.pem, key.pem: URI SAN
#                                 urn:humanagi:tenant:<t>:robot:<r>, clientAuth, 1 year
#   server [name...]              servers/<first-name>/cert.pem, key.pem: DNS SANs
#                                 exactly the names, serverAuth. With no names:
#                                 robot-link, ingest, localhost and IP 127.0.0.1
#   negatives                     negatives/<case>/cert.pem, key.pem for wrong-ca,
#                                 expired, server-only, no-uri-san, two-uri-sans,
#                                 both-usages
# --out defaults to deploy/compose/dev-robot-ca (git-ignored). Keys are mode 600.
set -euo pipefail

say() { echo "dev-robot-ca: $*"; }
die() { echo "dev-robot-ca: $*" >&2; exit 1; }

if [ "${NODE_ENV:-}" = "production" ] || [ -e /etc/humanagi ]; then
  die "refusing to run on an installed or production system: dev and CI only."
fi

openssl_major=$(openssl version 2>/dev/null | sed -n 's/^OpenSSL \([0-9][0-9]*\)\..*/\1/p')
if [ -z "$openssl_major" ] || [ "$openssl_major" -lt 3 ]; then
  die "needs OpenSSL 3 or later (found: $(openssl version 2>/dev/null || echo none)). On macOS: brew install openssl@3."
fi

repo_root=$(cd "$(dirname "$0")/../../.." && pwd)
out="$repo_root/deploy/compose/dev-robot-ca"
if [ "${1:-}" = "--out" ]; then
  [ $# -ge 2 ] || die "--out needs a directory"
  mkdir -p "$2"
  out=$(cd "$2" && pwd)
  shift 2
fi
cmd=${1:-}
[ -n "$cmd" ] || die "missing subcommand (init, robot, server, negatives)"
shift

ca_cert="$out/ca.pem"
ca_key="$out/ca.key"
uuid_re='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
# Synthetic identity used by the negative cases.
neg_tenant=00000000-0000-4000-8000-0000000000a1
neg_robot=00000000-0000-4000-8000-0000000000f1

need_ca() { [ -f "$ca_cert" ] && [ -f "$ca_key" ] || die "no CA in $out; run init first"; }

# new_ca <cert> <key> <common name>
new_ca() {
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 3650 \
    -subj "/CN=$3" -keyout "$2" -out "$1" 2>/dev/null
  chmod 600 "$2"
}

# issue <dir> <common name> <extensions> [<CA cert> <CA key>]
# Writes <dir>/cert.pem and <dir>/key.pem (EC P-256), valid one year.
issue() {
  local dir=$1 cn=$2 ext=$3 signer_cert=${4:-$ca_cert} signer_key=${5:-$ca_key}
  mkdir -p "$dir"
  openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=$cn" \
    -keyout "$dir/key.pem" -out "$dir/req.csr" 2>/dev/null
  openssl x509 -req -in "$dir/req.csr" -CA "$signer_cert" -CAkey "$signer_key" -CAcreateserial \
    -days 365 -extfile <(printf 'basicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature\n%s\n' "$ext") \
    -out "$dir/cert.pem" 2>/dev/null
  rm -f "$dir/req.csr"
  chmod 600 "$dir/key.pem"
}

robot_san() { printf 'URI:urn:humanagi:tenant:%s:robot:%s' "$1" "$2"; }

# expired <dir>: a robot certificate valid only on 2020-01-01, via `openssl ca`.
expired() {
  local dir=$1 work
  work=$(mktemp -d)
  mkdir -p "$dir"
  touch "$work/index.txt"
  echo 1000 > "$work/serial"
  cat > "$work/ca.cnf" <<EOF
[ca]
default_ca = dev
[dev]
database = $work/index.txt
serial = $work/serial
new_certs_dir = $work
certificate = $ca_cert
private_key = $ca_key
default_md = sha256
policy = any
copy_extensions = none
unique_subject = no
[any]
commonName = supplied
[ext]
basicConstraints = CA:FALSE
keyUsage = critical,digitalSignature
extendedKeyUsage = clientAuth
subjectAltName = $(robot_san "$neg_tenant" "$neg_robot")
EOF
  openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=expired" \
    -keyout "$dir/key.pem" -out "$work/req.csr" 2>/dev/null
  openssl ca -batch -config "$work/ca.cnf" -extensions ext -in "$work/req.csr" \
    -startdate 20200101000000Z -enddate 20200102000000Z -out "$dir/cert.pem" 2>/dev/null
  chmod 600 "$dir/key.pem"
  rm -rf "$work"
}

case "$cmd" in
  init)
    mkdir -p "$out"
    chmod 700 "$out"
    if [ ! -f "$ca_cert" ]; then
      new_ca "$ca_cert" "$ca_key" "HumanAGI Fleet DEV robot CA, not for production"
      say "created the development robot CA in $out (dev and CI only)."
    fi
    ;;
  robot)
    need_ca
    [ $# -eq 2 ] || die "usage: robot <tenant-uuid> <robot-uuid>"
    [[ $1 =~ $uuid_re ]] && [[ $2 =~ $uuid_re ]] || die "tenant and robot must be lowercase UUIDs"
    issue "$out/robots/$2" "robot $2" "extendedKeyUsage=clientAuth
subjectAltName=$(robot_san "$1" "$2")"
    say "issued robot $2 (tenant $1)."
    ;;
  server)
    need_ca
    if [ $# -eq 0 ]; then
      names=(robot-link ingest localhost)
      sans="DNS:robot-link,DNS:ingest,DNS:localhost,IP:127.0.0.1"
    else
      names=("$@")
      sans=$(printf 'DNS:%s,' "$@")
      sans=${sans%,}
    fi
    issue "$out/servers/${names[0]}" "${names[0]}" "extendedKeyUsage=serverAuth
subjectAltName=$sans"
    say "issued server ${names[0]} ($sans)."
    ;;
  negatives)
    need_ca
    neg="$out/negatives"
    san=$(robot_san "$neg_tenant" "$neg_robot")
    other="$neg/.other-ca"
    mkdir -p "$other"
    new_ca "$other/ca.pem" "$other/ca.key" "Unrelated CA (dev negative case)"
    issue "$neg/wrong-ca" "wrong-ca" "extendedKeyUsage=clientAuth
subjectAltName=$san" "$other/ca.pem" "$other/ca.key"
    rm -rf "$other"
    expired "$neg/expired"
    issue "$neg/server-only" "server-only" "extendedKeyUsage=serverAuth
subjectAltName=$san"
    issue "$neg/no-uri-san" "no-uri-san" "extendedKeyUsage=clientAuth"
    issue "$neg/two-uri-sans" "two-uri-sans" "extendedKeyUsage=clientAuth
subjectAltName=$san,$(robot_san "$neg_tenant" 00000000-0000-4000-8000-0000000000f2)"
    issue "$neg/both-usages" "both-usages" "extendedKeyUsage=clientAuth,serverAuth
subjectAltName=$san"
    say "issued negatives: wrong-ca expired server-only no-uri-san two-uri-sans both-usages."
    ;;
  *)
    die "unknown subcommand: $cmd (init, robot, server, negatives)"
    ;;
esac
