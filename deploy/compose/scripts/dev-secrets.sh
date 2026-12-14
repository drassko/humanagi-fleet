#!/usr/bin/env bash
# Creates or completes deploy/compose/.env from .env.example.
# - New file: keys marked "# secret" get a generated value; other keys are copied.
# - Existing file: keys missing from .env are appended (secrets generated); existing
#   values are never changed. Secret values are never printed. Safe to run repeatedly.
set -euo pipefail
cd "$(dirname "$0")/.."
example=.env.example
env=.env
# 32 alphanumeric characters: safe in .env, Compose interpolation and database URLs.
gen() { openssl rand -base64 48 | LC_ALL=C tr -dc 'A-Za-z0-9' | cut -c1-32; }
# The login cookie's key (F-04): base64url of 32 random bytes.
gen_key32() { openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n'; }

created=0
[ -f "$env" ] || { : >"$env"; chmod 600 "$env"; created=1; }
added=()
secret_next=0
while IFS= read -r line || [ -n "$line" ]; do
  if [[ "$line" =~ ^#[[:space:]]*secret[[:space:]]*$ ]]; then secret_next=1; continue; fi
  if [[ "$line" =~ ^([A-Z0-9_]+)=(.*)$ ]]; then
    key="${BASH_REMATCH[1]}"; value="${BASH_REMATCH[2]}"
    if ! grep -q "^${key}=" "$env"; then
      if [ "$secret_next" -eq 1 ]; then
        if [ "$key" = AUTH_COOKIE_KEY ]; then value="$(gen_key32)"; else value="$(gen)"; fi
      fi
      printf '%s=%s\n' "$key" "$value" >>"$env"
      added+=("$key")
    fi
  fi
  secret_next=0
done <"$example"

if [ "$created" -eq 1 ]; then
  echo "dev-secrets: created deploy/compose/.env (${#added[@]} keys)."
elif [ "${#added[@]}" -gt 0 ]; then
  echo "dev-secrets: added missing keys to deploy/compose/.env: ${added[*]}"
else
  echo "dev-secrets: deploy/compose/.env is complete."
fi
