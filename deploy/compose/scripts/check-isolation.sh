#!/usr/bin/env bash
# Checks a running dev stack against ADR-0028 (outbound access) and ADR-0030
# (TLS 1.3 on internal hops). Run after `pnpm dev`; CI runs it on a Linux runner.
#
# Probes run from inside each container's own network namespace
# (`docker run --network container:<id>`), so images without curl can be tested.
# "Refuses TLS 1.2" probes use `-k`: they test the protocol version only.
# "Answers over TLS 1.3" probes run curl inside the nginx container with its
# mounted internal CA (`--cacert`), so each server certificate and its name are
# verified too. The probe through nginx's /auth/ proxy proves nginx verifies
# Keycloak's certificate (proxy_ssl_verify). No CA file is read on the host.
#
# The API (F-03) is probed like the other services: no route out, TLS 1.3 only,
# verified through nginx, /v1/ready hidden from the published port.
#
# The provisioning broker (F-31) accepts only api's client certificate and reaches
# keycloak only (its own network).
#
# console-dev (F-02, the Vite dev server) likewise: no route out, TLS 1.3 only,
# no plain HTTP, verified through nginx. Production headers are checked by CI's
# console-image job, not here (this runs the dev override).
#
# robot-link (F-08) and ingest (F-12) end mutual TLS 1.3 themselves, on 8443 and
# 8444: each refuses TLS 1.2 and a client without a certificate, completes a
# handshake with a robot-CA client
# certificate (deploy/compose/certs/probe-client, from dev-robot-ca.sh
# probe-client), has no route out, and reaches PostgreSQL over TLS 1.3.
#
# The worker (F-20a §12) has no route out and publishes no port, reaches
# postgres over TLS 1.3, its storage client refuses TLS 1.2 (a throwaway
# TLS-1.2-only server, tls12-probe), and its storage key reaches map files only.
#
# Known, recorded exceptions (reported, not failed):
#   - nginx, robot-link and ingest reach the internet on Docker Desktop, which ignores
#     the edge and robot-edge networks' masquerade setting (ADR-0025). On Linux
#     this check fails hard.
#   - RustFS accepts TLS 1.2; it has no minimum-version option (ADR-0030).
#
# Exit codes: 0 all checks passed, 1 a check failed, 2 the checks could not run.
set -euo pipefail
cd "$(dirname "$0")/.."

curl_image=curlimages/curl:8.17.0
outside=${OUTSIDE_URL:-https://quay.io}
compose=(docker compose -f docker-compose.yml -f docker-compose.dev.yml)
failures=0

broken() { echo "check-isolation: cannot run: $1" >&2; exit 2; }

id_of() {
  local id
  id=$("${compose[@]}" ps -q "$1")
  [ -n "$id" ] || broken "service $1 is not running"
  echo "$id"
}

# probe <container id> <curl args...>: sets CODE to the HTTP status, or 000 when
# no connection or TLS handshake was possible. Anything else (the probe
# container itself failed) stops the script, so a broken probe never passes.
probe() {
  local id=$1 out; shift
  out=$(docker run --rm --network "container:$id" "$curl_image" \
    -s -o /dev/null -w '%{http_code}' --max-time 8 "$@" 2>/dev/null) || true
  [[ $out =~ ^[0-9]{3}$ ]] || broken "probe from $id gave '${out}' for: $*"
  CODE=$out
}

# port_closed <container id> <host> <port>: true when the connection is refused
# (curl exit 7). An open port of any protocol, or a probe failure, is false.
port_closed() {
  local rc=0
  docker run --rm --network "container:$1" "$curl_image" \
    -s --max-time 3 "telnet://$2:$3" </dev/null >/dev/null 2>&1 || rc=$?
  [ "$rc" -eq 7 ]
}

# verified <url>: sets CODE from curl inside nginx, TLS 1.3, verifying against
# the internal CA. 000 means no connection or a failed verification.
verified() {
  local out
  out=$(docker exec "$nginx" curl -s -o /dev/null -w '%{http_code}' --max-time 8 \
    --cacert /etc/humanagi/tls/ca.pem --tlsv1.3 "$1" 2>/dev/null) || true
  [[ $out =~ ^[0-9]{3}$ ]] || broken "verified probe gave '${out}' for: $1"
  CODE=$out
}

# probe_content_type <url>: from the host, through the published port; sets CODE
# and CTYPE (the response's Content-Type, empty when there is none).
probe_content_type() {
  local out
  out=$(curl -sk -o /dev/null -w '%{http_code} %{content_type}' --max-time 8 "$1") || true
  CODE=${out%% *}
  CTYPE=${out#* }
  [ "$CTYPE" = "$out" ] && CTYPE=""
  [[ $CODE =~ ^[0-9]{3}$ ]] || broken "content-type probe gave '${out}' for: $1"
}

pass() { echo "PASS  $1"; }
fail() { echo "FAIL  $1" >&2; failures=$((failures + 1)); }
known() { echo "KNOWN $1"; }

docker pull --quiet "$curl_image" >/dev/null || broken "cannot pull $curl_image"

pg=$(id_of postgres)
store=$(id_of objectstore)
kc=$(id_of keycloak)
nginx=$(id_of nginx)
api=$(id_of api)
consoledev=$(id_of console-dev)
broker=$(id_of provision-broker)
link=$(id_of robot-link)
ingest=$(id_of ingest)
worker=$(id_of worker)

desktop=false
docker info --format '{{.OperatingSystem}}' | grep -qi 'docker desktop' && desktop=true

echo "== Outbound access (ADR-0028), probing $outside"
for svc in postgres objectstore nginx api console-dev provision-broker robot-link ingest worker; do
  case $svc in postgres) id=$pg ;; objectstore) id=$store ;; nginx) id=$nginx ;; api) id=$api ;; console-dev) id=$consoledev ;; provision-broker) id=$broker ;; robot-link) id=$link ;; ingest) id=$ingest ;; worker) id=$worker ;; esac
  probe "$id" "$outside"
  if [ "$CODE" = 000 ]; then
    pass "$svc has no route out"
  elif { [ "$svc" = nginx ] || [ "$svc" = robot-link ] || [ "$svc" = ingest ]; } && $desktop; then
    known "$svc reached the internet ($CODE) on Docker Desktop; enforced on Linux only (ADR-0025)"
  else
    fail "$svc reached the internet ($CODE); it must have no route out"
  fi
done
probe "$kc" "$outside"
if [[ $CODE =~ ^[1-5][0-9][0-9]$ ]]; then
  pass "keycloak can reach configured outside targets ($CODE)"
else
  fail "keycloak cannot reach $outside; the egress network is broken"
fi

echo "== TLS on internal hops (ADR-0030)"
for target in "nginx https://localhost/healthz" \
  "keycloak https://keycloak:8443/auth/realms/humanagi" \
  "keycloak-management https://keycloak:9000/auth/health/ready"; do
  name=${target%% *}; url=${target#* }
  probe "$nginx" -k --tlsv1.2 --tls-max 1.2 "$url"
  [ "$CODE" = 000 ] && pass "$name refuses TLS 1.2" || fail "$name accepts TLS 1.2 ($CODE)"
  verified "$url"
  [ "$CODE" = 200 ] && pass "$name answers over verified TLS 1.3" \
    || fail "$name over verified TLS 1.3 returned $CODE"
done
verified https://localhost/auth/realms/humanagi
[ "$CODE" = 200 ] && pass "nginx proxies /auth/ to keycloak with certificate verification" \
  || fail "nginx /auth/ proxy returned $CODE (proxy_ssl_verify, CA or name broken?)"
# Port 80 is the one plain-HTTP listener: it must only redirect to HTTPS.
for path in / /auth/ /auth/realms/humanagi /v1/health; do
  out=$(docker exec "$nginx" curl -s -o /dev/null -w '%{http_code} %{redirect_url}' --max-time 8 \
    "http://localhost${path}" 2>/dev/null) || true
  if [[ $out =~ ^301\ https:// ]]; then
    pass "nginx port 80 redirects ${path} to HTTPS"
  else
    fail "nginx port 80 answered ${path} with '${out}'; it must only redirect to HTTPS"
  fi
done
probe "$nginx" http://keycloak:9000/auth/health/ready
[ "$CODE" = 000 ] && pass "keycloak management port refuses plain HTTP" \
  || fail "keycloak management port answers plain HTTP ($CODE)"
port_closed "$nginx" keycloak 8080 && pass "keycloak plain HTTP port 8080 is closed" \
  || fail "keycloak port 8080 is open"
port_closed "$nginx" keycloak 7800 && pass "keycloak cluster port 7800 is closed" \
  || fail "keycloak cluster port 7800 is open (expected KC_CACHE=local)"

verified https://objectstore:9000/health
[ "$CODE" = 200 ] && pass "objectstore answers over verified TLS 1.3" \
  || fail "objectstore over verified TLS 1.3 returned $CODE"
probe "$nginx" -k --tlsv1.2 --tls-max 1.2 https://objectstore:9000/health
if [ "$CODE" = 000 ]; then
  pass "objectstore refuses TLS 1.2 (the ADR-0030 exception can be removed)"
else
  known "objectstore accepts TLS 1.2; RustFS has no minimum-version option (ADR-0030)"
fi

# Signed file links (F-12 §9, §12): Nginx forwards only GET and HEAD under
# humanagi/t/<uuid>/, object storage refuses an unsigned request, and Nginx's
# hop to object storage is TLS 1.3 only. Object storage itself accepts TLS 1.2
# (above), so Nginx's proxy_ssl_protocols is what enforces the version: the
# running configuration's /files/ block must allow TLS 1.3 only and verify the
# certificate. The console's specs (image/headers.spec.ts, fleet/files.spec.ts)
# check the paths, methods, headers and signatures in more detail.
files_tenant=00000000-0000-4000-8000-000000000001
verified https://localhost/files/minio/health
[ "$CODE" = 404 ] && pass "nginx /files/ outside a tenant prefix is not forwarded" \
  || fail "nginx /files/minio/health returned $CODE; it must be 404"
verified "https://localhost/files/humanagi/t/${files_tenant}/x"
[ "$CODE" = 403 ] && pass "an unsigned /files/ request is refused by object storage" \
  || fail "an unsigned /files/ request returned $CODE; it must be 403"
out=$(docker exec "$nginx" curl -s -o /dev/null -w '%{http_code}' --max-time 8 -X POST \
  --cacert /etc/humanagi/tls/ca.pem --tlsv1.3 "https://localhost/files/humanagi/t/${files_tenant}/x" \
  2>/dev/null) || true
[ "$out" = 403 ] && pass "nginx refuses writing methods on /files/" \
  || fail "POST on /files/ returned '${out}'; it must be 403"
# Map uploads (F-13 §6, ADR-0048): PUT is forwarded only to an import's
# incoming key, and object storage refuses it there without a valid signature.
out=$(docker exec "$nginx" curl -s -o /dev/null -w '%{http_code}' --max-time 8 -X PUT \
  --data-binary x --cacert /etc/humanagi/tls/ca.pem --tlsv1.3 \
  "https://localhost/files/humanagi/t/${files_tenant}/x" 2>/dev/null) || true
[ "$out" = 403 ] && pass "nginx refuses PUT on /files/ outside an incoming map key" \
  || fail "PUT on /files/ outside an incoming key returned '${out}'; it must be 403"
incoming="t/${files_tenant}/sites/${files_tenant}/maps/${files_tenant}/incoming/${files_tenant}.pcd"
out=$(docker exec "$nginx" curl -s -o /dev/null -w '%{http_code}' --max-time 8 -X PUT \
  -H 'Content-Type: application/octet-stream' --data-binary x \
  --cacert /etc/humanagi/tls/ca.pem --tlsv1.3 "https://localhost/files/humanagi/${incoming}" \
  2>/dev/null) || true
[ "$out" = 403 ] && pass "an unsigned PUT on an incoming map key is refused by object storage" \
  || fail "an unsigned PUT on an incoming map key returned '${out}'; it must be 403"
# Both /files/ locations reach object storage over TLS 1.3 only, verifying it.
for which in download upload; do
  # Fixed strings (awk index), so no regular-expression escaping is involved.
  if [ "$which" = upload ]; then start='/incoming/[0-9a-f-]{36}'
  else start='location ~ "^/files/humanagi/t/[0-9a-f-]{36}/" {'; fi
  files_block=$(docker exec "$nginx" nginx -T 2>/dev/null \
    | awk -v p="$start" 'index($0, p) && /location/ {inside=1} inside{print} inside && /^[[:space:]]*}/{exit}')
  [ -n "$files_block" ] || broken "the /files/ ${which} location is missing from nginx -T"
  if grep -Eq '^[[:space:]]*proxy_ssl_protocols[[:space:]]+TLSv1\.3;' <<<"$files_block" \
    && grep -Eq '^[[:space:]]*proxy_ssl_verify[[:space:]]+on;' <<<"$files_block"; then
    pass "nginx reaches object storage for /files/ ${which}s over TLS 1.3 only, verifying its certificate"
  else
    fail "nginx's /files/ ${which} location must set 'proxy_ssl_protocols TLSv1.3;' and 'proxy_ssl_verify on;'"
  fi
done

# api → keycloak (F-04): the API's sign-in calls reach Keycloak over TLS 1.3 only.
probe "$api" -k --tlsv1.2 --tls-max 1.2 https://keycloak:8443/auth/realms/humanagi
[ "$CODE" = 000 ] && pass "keycloak refuses TLS 1.2 from api" || fail "keycloak accepts TLS 1.2 from api ($CODE)"
probe "$api" -k --tlsv1.3 https://keycloak:8443/auth/realms/humanagi
[ "$CODE" = 200 ] && pass "api reaches keycloak over TLS 1.3" || fail "api cannot reach keycloak over TLS 1.3 ($CODE)"

# The API (F-03): TLS 1.3 only, no plain HTTP, verified certificate for "api".
probe "$nginx" -k --tlsv1.2 --tls-max 1.2 https://api:8443/v1/health
[ "$CODE" = 000 ] && pass "api refuses TLS 1.2" || fail "api accepts TLS 1.2 ($CODE)"
probe "$nginx" http://api:8443/v1/health
[ "$CODE" = 000 ] && pass "api refuses plain HTTP" || fail "api answers plain HTTP ($CODE)"
for path in /v1/health /v1/ready; do
  verified "https://api:8443${path}"
  [ "$CODE" = 200 ] && pass "api answers ${path} over verified TLS 1.3" \
    || fail "api ${path} over verified TLS 1.3 returned $CODE"
done

# The console's dev server (F-02): TLS 1.3 only, no plain HTTP, certificate for "console-dev".
probe "$nginx" -k --tlsv1.2 --tls-max 1.2 https://console-dev:5443/
[ "$CODE" = 000 ] && pass "console-dev refuses TLS 1.2" || fail "console-dev accepts TLS 1.2 ($CODE)"
probe "$nginx" http://console-dev:5443/
[ "$CODE" = 000 ] && pass "console-dev refuses plain HTTP" || fail "console-dev answers plain HTTP ($CODE)"
verified https://console-dev:5443/
[ "$CODE" = 200 ] && pass "console-dev answers over verified TLS 1.3" \
  || fail "console-dev over verified TLS 1.3 returned $CODE"

# The provisioning broker (F-31 §3): only api's client certificate is accepted,
# over TLS 1.3, and the broker reaches keycloak but nothing else inside.
# broker_call <cert> <key>: a POST from inside api with that certificate; prints
# the HTTP status, or 000 when the TLS handshake was refused.
broker_call() {
  docker exec "$api" node -e "
    const https = require('node:https'), fs = require('node:fs');
    const d = '/etc/humanagi/tls/';
    const opts = { method: 'POST', host: 'provision-broker', port: 8445, path: '/v1/org.members',
      ca: fs.readFileSync(d + 'ca.pem'), minVersion: 'TLSv1.3', timeout: 8000,
      headers: { 'content-type': 'application/json' } };
    if ('$1' !== '') { opts.cert = fs.readFileSync(d + '$1'); opts.key = fs.readFileSync(d + '$2'); }
    const req = https.request(opts, (res) => { res.resume(); console.log(res.statusCode); });
    req.on('error', () => console.log('000'));
    req.on('timeout', () => req.destroy());
    req.end('{}');
  " 2>/dev/null || echo 000
}
code=$(broker_call "" "")
[ "$code" = 000 ] && pass "provision-broker refuses a client without a certificate" \
  || fail "provision-broker answered $code without a client certificate"
code=$(broker_call tls.pem tls.key)
[ "$code" = 000 ] || [ "$code" = 403 ] && pass "provision-broker refuses a server-only certificate" \
  || fail "provision-broker answered $code to a server-only certificate"
code=$(broker_call client.pem client.key)
# 400: the body ({}) is refused by the verb's schema, so the certificate was accepted.
[ "$code" = 400 ] && pass "provision-broker accepts api's client certificate" \
  || fail "provision-broker answered $code to api's client certificate; expected 400"
probe "$broker" -k --tlsv1.3 https://keycloak:8443/auth/realms/humanagi
[ "$CODE" = 200 ] && pass "provision-broker reaches keycloak over TLS 1.3" \
  || fail "provision-broker cannot reach keycloak ($CODE)"
# F-39 (ADR-0040): the broker reaches postgres for its provisioner login.
docker exec "$broker" node -e 'require("net").connect(5432,"postgres").on("connect",()=>process.exit(0)).on("error",()=>process.exit(1))' \
  && pass "provision-broker reaches postgres" || fail "provision-broker cannot reach postgres"
for target in objectstore:9000 nginx:443; do
  probe "$broker" -k "https://${target}/"
  [ "$CODE" = 000 ] && pass "provision-broker cannot reach ${target%%:*}" \
    || fail "provision-broker reached ${target%%:*} ($CODE)"
done
# Its login executes the provisioning functions only: no table privileges.
# Over the local socket (trust, pg_hba.conf), so no password is needed here.
out=$(docker exec "$pg" sh -c 'psql -U humanagi_provisioner -d "$POSTGRES_DB" -c "select 1 from app.platform_grants"' 2>&1 || true)
grep -qi 'permission denied' <<<"$out" \
  && pass "humanagi_provisioner cannot read app.platform_grants" \
  || fail "humanagi_provisioner read app.platform_grants: $out"

# robot-link (F-08) on 8443 and ingest (F-12) on 8444: mutual TLS 1.3, probed
# from inside nginx's network namespace (both share the internal network with it).
probe_dir="$(pwd)/certs/probe-client"
[ -f "$probe_dir/cert.pem" ] || broken "no probe client certificate: run dev-robot-ca.sh probe-client"
for target in robot-link:8443:humanagi_robot_link ingest:8444:humanagi_ingest; do
  IFS=: read -r svc port login <<<"$target"
  probe "$nginx" -k --tlsv1.2 --tls-max 1.2 "https://$svc:$port/"
  [ "$CODE" = 000 ] && pass "$svc refuses TLS 1.2" || fail "$svc accepts TLS 1.2 ($CODE)"
  probe "$nginx" -k --tlsv1.3 --http2 "https://$svc:$port/"
  [ "$CODE" = 000 ] && pass "$svc refuses a client without a certificate" \
    || fail "$svc answered $CODE to a client without a certificate"
  out=$(docker run --rm --network "container:$nginx" -v "$probe_dir:/c:ro" "$curl_image" \
    -s -o /dev/null -w '%{http_code}' --max-time 8 --tlsv1.3 --http2 \
    --cert /c/cert.pem --key /c/key.pem --cacert /c/root.pem "https://$svc:$port/" 2>/dev/null) || true
  if [[ $out =~ ^[1-5][0-9][0-9]$ ]]; then
    pass "$svc completes a verified TLS 1.3 handshake with a robot-CA client certificate ($out)"
  else
    fail "$svc refused a valid robot-CA client certificate ('$out')"
  fi
  ssl_sql="select string_agg(distinct coalesce(s.version, 'none'), ',') from pg_stat_ssl s join pg_stat_activity a on a.pid = s.pid where a.usename = '$login'"
  out=$(docker exec -e Q="$ssl_sql" "$pg" sh -c 'psql -U postgres -d "$POSTGRES_DB" -tA -c "$Q"' 2>&1 || true)
  [ "$out" = TLSv1.3 ] && pass "$svc reaches postgres over TLS 1.3 only" \
    || fail "$svc's postgres connections use '${out}'; expected TLSv1.3"
done

# The worker (F-20a §12): postgres over TLS 1.3, the storage client refuses
# TLS 1.2, and the storage key reaches map files only. Exit 2 from a probe
# means it could not run, which counts as broken, never as a pass.
ssl_sql="select string_agg(distinct coalesce(s.version, 'none'), ',') from pg_stat_ssl s join pg_stat_activity a on a.pid = s.pid where a.usename = 'humanagi_worker'"
out=$(docker exec -e Q="$ssl_sql" "$pg" sh -c 'psql -U postgres -d "$POSTGRES_DB" -tA -c "$Q"' 2>&1 || true)
[ "$out" = TLSv1.3 ] && pass "worker reaches postgres over TLS 1.3 only" \
  || fail "worker's postgres connections use '${out}'; expected TLSv1.3"
tls12_image=alpine/openssl@sha256:72ac6c059a033219aa3360ed623af5f77e875f03e8ed652c6a122b40c940e272
tls12_dir="$(pwd)/certs/tls12-probe"
[ -f "$tls12_dir/tls.pem" ] || broken "no tls12-probe certificate: run dev-certs.sh"
project=${COMPOSE_PROJECT_NAME:-humanagi}
tls12=$(docker run -d --rm --network "${project}_internal" --network-alias tls12-probe \
  -v "$tls12_dir:/c:ro" "$tls12_image" s_server -tls1_2 -accept 9443 -quiet \
  -cert /c/tls.pem -key /c/tls.key) || broken "cannot start the TLS 1.2 probe server"
rc=2
for _ in 1 2 3 4 5 6 7 8 9 10; do
  rc=0
  docker exec "$worker" python -m humanagi_worker.tlsprobe tls12-probe 9443 >/dev/null 2>&1 || rc=$?
  [ "$rc" -ne 2 ] && break
  sleep 1
done
docker rm -f "$tls12" >/dev/null 2>&1 || true
case $rc in
  0) pass "worker's storage client refuses TLS 1.2" ;;
  1) fail "worker's storage client completed a TLS 1.2 handshake" ;;
  *) broken "the worker's TLS 1.2 probe could not run (exit $rc)" ;;
esac
rc=0
out=$(docker exec "$worker" python -m humanagi_worker.storageprobe 2>&1) || rc=$?
case $rc in
  0) pass "worker's storage key reaches map files only ($out)" ;;
  1) fail "worker's storage key policy is wrong: $out" ;;
  *) broken "the worker's storage probe could not run: $out" ;;
esac

# PostgreSQL is probed with psql inside its own container, over TCP to its
# service name; both attempts must fail before any password is asked for.
pg_try() {
  docker exec "$pg" psql "host=postgres port=5432 user=postgres dbname=postgres connect_timeout=5 $1" \
    -c 'select 1' 2>&1 || true
}
out=$(pg_try "sslmode=disable")
grep -qi 'no encryption' <<<"$out" \
  && pass "postgres rejects unencrypted connections" || fail "postgres plaintext: $out"
out=$(pg_try "sslmode=require ssl_max_protocol_version=TLSv1.2")
grep -qiE 'protocol version|unsupported protocol|alert' <<<"$out" \
  && pass "postgres refuses TLS 1.2" || fail "postgres TLS 1.2: $out"

echo "== Published port"
published=$("${compose[@]}" port nginx 443) || broken "nginx publishes no port 443"
code=$(curl -sk -o /dev/null -w '%{http_code}' --max-time 8 "https://${published}/healthz") || true
[ "$code" = 200 ] && pass "nginx answers on the host at ${published}" \
  || fail "nginx is not reachable on the host at ${published} ($code)"
# JSON, not the placeholder page: a 200 alone would also come from nginx's own `location /`.
probe_content_type "https://${published}/v1/health"
if [ "$CODE" = 200 ] && [[ $CTYPE == application/json* ]]; then
  pass "nginx proxies /v1/health to api with certificate verification"
else
  fail "nginx /v1/health answered $CODE '${CTYPE}' (no /v1/ route, or proxy_ssl_verify, CA or name broken?)"
fi
# The console through nginx: HTML from console-dev, so the proxy verified its certificate.
probe_content_type "https://${published}/"
if [ "$CODE" = 200 ] && [[ $CTYPE == text/html* ]]; then
  pass "nginx proxies / to console-dev with certificate verification"
else
  fail "nginx / answered $CODE '${CTYPE}' (console-dev down, or proxy_ssl_verify, CA or name broken?)"
fi
# Keycloak's admin console, master realm and account console (F-04): refused from outside.
for path in /auth/admin/ /auth/realms/master/ /auth/realms/humanagi/account; do
  code=$(curl -sk -o /dev/null -w '%{http_code}' --max-time 8 "https://${published}${path}") || true
  [ "$code" = 404 ] && pass "${path} is refused through nginx" \
    || fail "${path} through nginx answered ${code}; expected 404"
done
# The one-shot tools publish no port (they are not running, so read their definition).
if "${compose[@]}" config --format json 2>/dev/null \
  | python3 -c 'import json,sys; s=json.load(sys.stdin)["services"]; sys.exit(any(s.get(n,{}).get("ports") for n in ("realm-provision","provision","provision-broker","worker","worker-pytest","objectstore-provision")))'; then
  pass "realm-provision, provision, provision-broker, worker, worker-pytest and objectstore-provision publish no port"
else
  fail "realm-provision, provision, provision-broker, worker, worker-pytest or objectstore-provision publishes a port"
fi

for path in /v1/ready /v1/does-not-exist; do
  probe_content_type "https://${published}${path}"
  if [ "$CODE" = 404 ] && [[ $CTYPE == application/problem+json* ]]; then
    pass "${path} answers 404 problem+json through nginx"
  else
    fail "${path} through nginx answered $CODE '${CTYPE}'; expected 404 application/problem+json"
  fi
done

if [ "$failures" -gt 0 ]; then
  echo "check-isolation: $failures check(s) failed." >&2
  exit 1
fi
echo "check-isolation: all checks passed."
