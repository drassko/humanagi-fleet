#!/bin/sh
# Creates Keycloak's own database and user. Runs once, on an empty data volume.
# Application schemas are created by dbmate migrations, never here.
set -eu
psql -v ON_ERROR_STOP=1 --username postgres --dbname postgres \
  -v kc_user="$KEYCLOAK_DB_USER" -v kc_pass="$KEYCLOAK_DB_PASSWORD" -v kc_db="$KEYCLOAK_DB_NAME" <<'SQL'
-- A failed statement would otherwise be logged in full, password included (rule 15).
SET log_min_error_statement = panic;
SET log_statement = 'none';
CREATE ROLE :"kc_user" LOGIN PASSWORD :'kc_pass';
CREATE DATABASE :"kc_db" OWNER :"kc_user";
SQL
