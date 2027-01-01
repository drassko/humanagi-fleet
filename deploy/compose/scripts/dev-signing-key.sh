#!/usr/bin/env bash
# Development platform signing key (F-18a, ADR-0027): DEV AND CI ONLY. One Ed25519
# key that api signs delivery offers with; robots get its public half in their
# enrollment answer. Production keys are F-29's (`humanagi install`, rotation).
#
# Writes deploy/compose/certs/api-signing/signing-key.pem (PKCS#8) and
# signing-key.pub (SPKI PEM), once: an existing key is kept, so enrolled dev
# robots keep verifying. The folder is mounted read-only into api alone; the
# key is 644 because containers run as other users than the checkout's owner
# (as dev-certs.sh does). Needs OpenSSL 3 (macOS: brew install openssl@3).
set -euo pipefail
cd "$(dirname "$0")/.."
out=certs/api-signing
mkdir -p "$out"
if [[ -f "$out/signing-key.pem" ]]; then
  echo "dev signing key kept: $out/signing-key.pem"
  exit 0
fi
openssl=$(command -v /opt/homebrew/opt/openssl@3/bin/openssl || command -v /usr/local/opt/openssl@3/bin/openssl || command -v openssl)
"$openssl" genpkey -algorithm ed25519 -out "$out/signing-key.pem"
"$openssl" pkey -in "$out/signing-key.pem" -pubout -out "$out/signing-key.pub"
chmod 644 "$out/signing-key.pem" "$out/signing-key.pub"
echo "dev signing key written: $out/signing-key.pem"
