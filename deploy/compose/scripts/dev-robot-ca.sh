#!/usr/bin/env bash
# Development robot CA (F-06, F-07): DEV AND CI ONLY. It mirrors ADR-0027 with
# a root and an intermediate kept together on this machine (production keeps
# the root offline; F-29 owns production keys). The intermediate signs robot
# client certificates (through enrollment, F-07) and the robot-facing server
# certificates: robot-link, ingest and Nginx's robot hostname (ADR-0041,
# ADR-0042). It is separate from the internal service CA in deploy/compose/dev-ca
# (ADR-0030).
#
# Usage: dev-robot-ca.sh [--out <dir>] <subcommand> [args]
#   init                 root.pem/root.key (10 years) and intermediate.pem/.key
#                        (3 years), chain.pem (intermediate, then root). An F-06
#                        single-level CA (ca.pem) found in <dir> is replaced.
#   server [name...]     servers/<first-name>/cert.pem (with the intermediate),
#                        key.pem: DNS SANs exactly the names, serverAuth. With no
#                        names: robot-link, ingest, localhost and IP 127.0.0.1
#   negatives            negatives/<case>/cert.pem, key.pem for wrong-ca, expired,
#                        server-only, no-uri-san, two-uri-sans, both-usages
#   nginx <name>         deploy/compose/certs/nginx/robots.pem (with the
#                        intermediate) and robots.key for DNS:<name>, Nginx's robot
#                        hostname; reissued when the name changes
#   api                  copies intermediate.pem, intermediate.key and root.pem
#                        into deploy/compose/certs/api-robot-ca/ for api's signer
#   robot-link <name>    deploy/compose/certs/robot-link/robot-server.pem (with
#                        the intermediate), robot-server.key and robot-chain.pem
#                        for robot-link: DNS SANs robot-link, <name> (the robot
#                        hostname) and localhost; reissued when the name changes (F-08)
#   ingest <name>        the same for ingest (F-12): deploy/compose/certs/ingest/,
#                        DNS SANs ingest, <name> and localhost
#   probe-client         deploy/compose/certs/probe-client/cert.pem, key.pem and
#                        root.pem: one client certificate for an unregistered
#                        robot, used only by check-isolation.sh to prove a
#                        TLS 1.3 handshake with robot-link (F-08)
# Robot certificates come from enrollment, or in tests from the signer core
# (packages/robot-identity); this script issues none, except the probe client,
# which names no registered robot, so robot-link refuses its stream.
# --out defaults to deploy/compose/dev-robot-ca (git-ignored, mode 700). Keys in
# it are mode 600; keys copied into mounted folders are 644, because containers
# run as other users than the one who owns the checkout (as dev-certs.sh does).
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
[ -n "$cmd" ] || die "missing subcommand (init, server, negatives, nginx, api)"
shift

root_cert="$out/root.pem"
root_key="$out/root.key"
ca_cert="$out/intermediate.pem"
ca_key="$out/intermediate.key"
chain="$out/chain.pem"
uuid_re='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
# Synthetic identity used by the negative cases.
neg_tenant=00000000-0000-4000-8000-0000000000a1
neg_robot=00000000-0000-4000-8000-0000000000f1

need_ca() { [ -f "$ca_cert" ] && [ -f "$ca_key" ] && [ -f "$root_cert" ] || die "no CA in $out; run init first"; }

# new_ca <cert> <key> <common name>
new_ca() {
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 3650 \
    -subj "/CN=$3" -keyout "$2" -out "$1" 2>/dev/null
  chmod 600 "$2"
}

# new_root <cert> <key> <common name>: a self-signed CA, 10 years.
new_root() {
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 3650 \
    -subj "/CN=$3" -keyout "$2" -out "$1" \
    -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" \
    2>/dev/null
  chmod 600 "$2"
}

# new_intermediate <cert> <key> <common name>: signed by the root, 3 years, path length 0.
new_intermediate() {
  openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=$3" \
    -keyout "$2" -out "$1.csr" 2>/dev/null
  openssl x509 -req -in "$1.csr" -CA "$root_cert" -CAkey "$root_key" -CAcreateserial -days 1095 \
    -extfile <(printf 'basicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid\n') \
    -out "$1" 2>/dev/null
  rm -f "$1.csr"
  chmod 600 "$2"
}

# issue <dir> <common name> <extensions> [<CA cert> <CA key>]
# Writes <dir>/cert.pem (the certificate, then the intermediate when the
# intermediate signed it) and <dir>/key.pem (EC P-256), valid one year.
issue() {
  local dir=$1 cn=$2 ext=$3 signer_cert=${4:-$ca_cert} signer_key=${5:-$ca_key}
  mkdir -p "$dir"
  openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=$cn" \
    -keyout "$dir/key.pem" -out "$dir/req.csr" 2>/dev/null
  openssl x509 -req -in "$dir/req.csr" -CA "$signer_cert" -CAkey "$signer_key" -CAcreateserial \
    -days 365 -extfile <(printf 'basicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature\n%s\n' "$ext") \
    -out "$dir/cert.pem" 2>/dev/null
  rm -f "$dir/req.csr"
  if [ "$signer_cert" = "$ca_cert" ]; then cat "$ca_cert" >> "$dir/cert.pem"; fi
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
  cat "$ca_cert" >> "$dir/cert.pem"
  chmod 600 "$dir/key.pem"
  rm -rf "$work"
}

case "$cmd" in
  init)
    mkdir -p "$out"
    chmod 700 "$out"
    if [ -f "$out/ca.pem" ]; then
      rm -rf "$out/ca.pem" "$out/ca.key" "$out/ca.srl" "$out/robots" "$out/servers" "$out/negatives"
      say "replaced the F-06 single-level CA in $out with a root and an intermediate."
    fi
    if [ ! -f "$root_cert" ]; then
      new_root "$root_cert" "$root_key" "HumanAGI Fleet DEV robot root, not for production"
      rm -f "$ca_cert" "$ca_key"
      say "created the development robot root in $out (dev and CI only)."
    fi
    if [ ! -f "$ca_cert" ]; then
      new_intermediate "$ca_cert" "$ca_key" "HumanAGI Fleet DEV robot intermediate"
      say "created the development robot intermediate."
    fi
    cat "$ca_cert" "$root_cert" > "$chain"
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
  nginx)
    need_ca
    [ $# -eq 1 ] || die "usage: nginx <robot hostname>"
    [[ $1 =~ ^[A-Za-z0-9.-]+$ ]] || die "the robot hostname must be a DNS name (ADR-0042), not an address"
    dir="$repo_root/deploy/compose/certs/nginx"
    mkdir -p "$dir"
    if [ -f "$dir/robots.pem" ] &&
      openssl x509 -in "$dir/robots.pem" -noout -ext subjectAltName 2>/dev/null | grep -q "DNS:$1\$"; then
      exit 0
    fi
    issue "$dir/.robots" "$1" "extendedKeyUsage=serverAuth
subjectAltName=DNS:$1"
    mv "$dir/.robots/cert.pem" "$dir/robots.pem"
    mv "$dir/.robots/key.pem" "$dir/robots.key"
    rm -rf "$dir/.robots"
    chmod 644 "$dir/robots.key"
    say "issued Nginx's robot hostname certificate for $1."
    ;;
  api)
    need_ca
    dir="$repo_root/deploy/compose/certs/api-robot-ca"
    mkdir -p "$dir"
    chmod 755 "$dir"
    cp "$ca_cert" "$dir/intermediate.pem"
    cp "$ca_key" "$dir/intermediate.key"
    cp "$root_cert" "$dir/root.pem"
    chmod 644 "$dir/intermediate.pem" "$dir/intermediate.key" "$dir/root.pem"
    say "copied the intermediate and root to $dir for api."
    ;;
  robot-link | ingest)
    # The two robot-facing services (F-08, F-12): same profile, own folder.
    need_ca
    service="$cmd"
    [ $# -eq 1 ] || die "usage: $service <robot hostname>"
    [[ $1 =~ ^[A-Za-z0-9.-]+$ ]] || die "the robot hostname must be a DNS name (ADR-0042), not an address"
    dir="$repo_root/deploy/compose/certs/$service"
    mkdir -p "$dir"
    if [ -f "$dir/robot-server.pem" ] &&
      openssl x509 -in "$dir/robot-server.pem" -noout -ext subjectAltName 2>/dev/null | grep -q "DNS:$1,"; then
      cp "$chain" "$dir/robot-chain.pem"
      exit 0
    fi
    issue "$dir/.server" "$service" "extendedKeyUsage=serverAuth
subjectAltName=DNS:$service,DNS:$1,DNS:localhost"
    mv "$dir/.server/cert.pem" "$dir/robot-server.pem"
    mv "$dir/.server/key.pem" "$dir/robot-server.key"
    rm -rf "$dir/.server"
    cp "$chain" "$dir/robot-chain.pem"
    chmod 644 "$dir/robot-server.key" "$dir/robot-server.pem" "$dir/robot-chain.pem"
    say "issued $service's server certificate for $service and $1."
    ;;
  probe-client)
    need_ca
    dir="$repo_root/deploy/compose/certs/probe-client"
    if [ ! -f "$dir/cert.pem" ]; then
      issue "$dir" probe-client "extendedKeyUsage=clientAuth
subjectAltName=$(robot_san "$neg_tenant" 00000000-0000-4000-8000-0000000000f3)"
      say "issued the isolation probe's client certificate."
    fi
    cp "$root_cert" "$dir/root.pem"
    chmod 644 "$dir/key.pem" "$dir/cert.pem" "$dir/root.pem"
    ;;
  *)
    die "unknown subcommand: $cmd (init, server, negatives, nginx, api, robot-link, ingest, probe-client)"
    ;;
esac
