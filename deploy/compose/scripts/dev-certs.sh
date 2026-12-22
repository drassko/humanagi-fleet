#!/usr/bin/env bash
# Development TLS material (ADR-0030), all ignored by Git and never used outside dev:
#   deploy/compose/dev-ca/          dev internal CA; its private key is never mounted
#   deploy/compose/certs/<service>/ what one service may see: its own certificate
#                                   and key (if it serves TLS) plus ca.pem
# Each service mounts only its own folder. Existing files are kept; delete both
# folders to regenerate.
set -euo pipefail
cd "$(dirname "$0")/.."
ca=dev-ca
certs=certs
days=825
mkdir -p "$ca"
chmod 700 "$ca"

if [ ! -f "$ca/ca.pem" ]; then
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 3650 \
    -subj "/CN=HumanAGI Fleet dev internal CA" -keyout "$ca/ca.key" -out "$ca/ca.pem" 2>/dev/null
  chmod 600 "$ca/ca.key"
  echo "dev-certs: created dev internal CA."
fi

# issue <service> <SANs> [<cert file name> <key file name> [<extended key usage>]]
issue() {
  local svc=$1 sans=$2 crt=${3:-tls.pem} key=${4:-tls.key} usage=${5:-serverAuth} dir=$certs/$1
  mkdir -p "$dir"
  cp "$ca/ca.pem" "$dir/ca.pem"
  [ -f "$dir/$crt" ] && return 0
  openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=$svc" \
    -keyout "$dir/$key" -out "$dir/server.csr" 2>/dev/null
  openssl x509 -req -in "$dir/server.csr" -CA "$ca/ca.pem" -CAkey "$ca/ca.key" -CAcreateserial \
    -days "$days" -extfile <(printf 'subjectAltName=%s\nextendedKeyUsage=%s\n' "$sans" "$usage") \
    -out "$dir/$crt" 2>/dev/null
  rm -f "$dir/server.csr"
  # Containers run as other users than the developer; the key is readable inside
  # its own read-only mount only. PostgreSQL copies its key to mode 600 at start.
  chmod 644 "$dir/$key"
  echo "dev-certs: issued $svc."
}

# "nginx": the stack tests reach Nginx by its service name (F-13 plan P4).
issue nginx "DNS:localhost,DNS:nginx,IP:127.0.0.1"
issue postgres "DNS:postgres,DNS:localhost"
issue keycloak "DNS:keycloak,DNS:localhost"
issue objectstore "DNS:objectstore,DNS:localhost" rustfs_cert.pem rustfs_key.pem
issue api "DNS:api"
# api's client certificate for the provisioning broker (F-31 §3), in api's own folder.
issue api "DNS:api" client.pem client.key clientAuth
issue provision-broker "DNS:provision-broker"
issue console-dev "DNS:console-dev"
# The isolation check's throwaway TLS 1.2 server (F-20a §12).
issue tls12-probe "DNS:tls12-probe"
# Clients only: trust the CA, no certificate of their own.
for client in migrate db-provision api-test realm-provision provision robot-link robot-link-test dev-fleet ingest ingest-test worker worker-pytest worker-test objectstore-provision maps-test; do
  mkdir -p "$certs/$client"
  cp "$ca/ca.pem" "$certs/$client/ca.pem"
done
