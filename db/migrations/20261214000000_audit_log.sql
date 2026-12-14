-- The audit log (F-05, ADR-0035; design docs/designs/F-05-audit-log.md).
-- Two append-only tables: one hash chain per tenant (app.audit_events) and one
-- platform chain (app.platform_audit_events), each with a head row. Rows are
-- written only through SECURITY DEFINER functions, which take the next
-- sequence number under a lock on the head and compute the SHA-256 hash in the
-- database (hash version 1, Technical Plan §2). No runtime role may insert,
-- update or delete audit rows; ENABLE ALWAYS triggers refuse UPDATE, DELETE and
-- TRUNCATE even for the owner and a superuser.
-- migrate:up

-- As postgres: humanagi_owner (NOCREATEROLE) cannot alter roles. The platform
-- login gets the same limits F-03 gave humanagi_api (Technical Plan §4).
ALTER ROLE humanagi_platform SET statement_timeout = '30s';
ALTER ROLE humanagi_platform SET idle_in_transaction_session_timeout = '60s';

SET LOCAL ROLE humanagi_owner;

-- Tables --------------------------------------------------------------------

-- The CHECKs never change for rows already written (rows are never migrated).
CREATE TABLE app.audit_events (
  tenant_id uuid NOT NULL,
  seq bigint NOT NULL CHECK (seq >= 1),
  hash_version smallint NOT NULL CHECK (hash_version = 1),
  recorded_at timestamptz NOT NULL,
  actor_kind text NOT NULL
    CHECK (actor_kind IN ('person', 'support', 'integration', 'worker', 'robot', 'system')),
  actor_id uuid,
  on_behalf_of uuid,
  request_id text NOT NULL CHECK (length(request_id) BETWEEN 1 AND 128),
  action text NOT NULL CHECK (action ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){2,}$'),
  stage text NOT NULL CHECK (stage IN ('done', 'requested', 'succeeded', 'failed')),
  correlates_seq bigint,
  target_kind text NOT NULL CHECK (target_kind ~ '^[a-z][a-z0-9_]*$'),
  target_id uuid,
  reason text CHECK (reason IS NULL OR length(reason) <= 500),
  details jsonb NOT NULL DEFAULT '{}'
    CHECK (jsonb_typeof(details) = 'object' AND octet_length(details::text) <= 2048),
  prev_hash bytea NOT NULL CHECK (octet_length(prev_hash) = 32),
  hash bytea NOT NULL CHECK (octet_length(hash) = 32),
  PRIMARY KEY (tenant_id, seq),
  CHECK ((actor_kind = 'system') = (actor_id IS NULL)),
  CHECK ((actor_kind = 'support') = (on_behalf_of IS NOT NULL)),
  CHECK ((stage IN ('succeeded', 'failed')) = (correlates_seq IS NOT NULL))
);

-- One row per outcome stage per request (Technical Plan §6).
CREATE UNIQUE INDEX audit_events_one_outcome
  ON app.audit_events (tenant_id, correlates_seq, stage) WHERE correlates_seq IS NOT NULL;

CREATE TABLE app.platform_audit_events (
  seq bigint PRIMARY KEY CHECK (seq >= 1),
  hash_version smallint NOT NULL CHECK (hash_version = 1),
  recorded_at timestamptz NOT NULL,
  actor_kind text NOT NULL
    CHECK (actor_kind IN ('person', 'support', 'integration', 'worker', 'robot', 'system')),
  actor_id uuid,
  on_behalf_of uuid,
  request_id text NOT NULL CHECK (length(request_id) BETWEEN 1 AND 128),
  action text NOT NULL CHECK (action ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){2,}$'),
  stage text NOT NULL CHECK (stage IN ('done', 'requested', 'succeeded', 'failed')),
  correlates_seq bigint,
  target_kind text NOT NULL CHECK (target_kind ~ '^[a-z][a-z0-9_]*$'),
  target_id uuid,
  reason text CHECK (reason IS NULL OR length(reason) <= 500),
  details jsonb NOT NULL DEFAULT '{}'
    CHECK (jsonb_typeof(details) = 'object' AND octet_length(details::text) <= 2048),
  prev_hash bytea NOT NULL CHECK (octet_length(prev_hash) = 32),
  hash bytea NOT NULL CHECK (octet_length(hash) = 32),
  CHECK ((actor_kind = 'system') = (actor_id IS NULL)),
  CHECK ((actor_kind = 'support') = (on_behalf_of IS NOT NULL)),
  CHECK ((stage IN ('succeeded', 'failed')) = (correlates_seq IS NOT NULL))
);

CREATE UNIQUE INDEX platform_audit_events_one_outcome
  ON app.platform_audit_events (correlates_seq, stage) WHERE correlates_seq IS NOT NULL;

-- Head rows: the latest sequence number and hash, and the verification status.
-- The status is for display and alerting, never evidence (Technical Plan §1).
CREATE TABLE app.audit_heads (
  tenant_id uuid PRIMARY KEY,
  seq bigint NOT NULL,
  hash bytea NOT NULL CHECK (octet_length(hash) = 32),
  verified_seq bigint NOT NULL DEFAULT 0,
  verified_at timestamptz,
  state text NOT NULL DEFAULT 'ok' CHECK (state IN ('ok', 'broken')),
  broken_at_seq bigint,
  broken_reason text CHECK (broken_reason IN ('seq_gap', 'link_mismatch', 'hash_mismatch',
    'unknown_hash_version', 'cross_anchor_missing', 'head_mismatch', 'truncated', 'anchor_mismatch'))
);

CREATE TABLE app.platform_audit_head (
  id boolean PRIMARY KEY CHECK (id),
  seq bigint NOT NULL,
  hash bytea NOT NULL CHECK (octet_length(hash) = 32),
  verified_seq bigint NOT NULL DEFAULT 0,
  verified_at timestamptz,
  state text NOT NULL DEFAULT 'ok' CHECK (state IN ('ok', 'broken')),
  broken_at_seq bigint,
  broken_reason text CHECK (broken_reason IN ('seq_gap', 'link_mismatch', 'hash_mismatch',
    'unknown_hash_version', 'cross_anchor_missing', 'head_mismatch', 'truncated', 'anchor_mismatch'))
);

-- Row-level security on the two tenant tables (the F-03 policy shape).
ALTER TABLE app.audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.audit_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.audit_events FOR ALL TO humanagi_tenant_rw, humanagi_owner
  USING (tenant_id = (SELECT app.current_tenant()))
  WITH CHECK (tenant_id = (SELECT app.current_tenant()));

ALTER TABLE app.audit_heads ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.audit_heads FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.audit_heads FOR ALL TO humanagi_tenant_rw, humanagi_owner
  USING (tenant_id = (SELECT app.current_tenant()))
  WITH CHECK (tenant_id = (SELECT app.current_tenant()));

-- Reads only. Nothing on the head tables: only the definer functions use them.
GRANT SELECT ON app.audit_events TO humanagi_tenant_rw;
GRANT SELECT ON app.platform_audit_events TO humanagi_api, humanagi_platform;

-- Append-only triggers -------------------------------------------------------

CREATE FUNCTION app.audit_refuse_change() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, app, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'audit rows are append-only'
    USING ERRCODE = 'P0001', HINT = 'humanagi:audit-append-only';
END
$$;

CREATE TRIGGER audit_events_append_only_row BEFORE UPDATE OR DELETE ON app.audit_events
  FOR EACH ROW EXECUTE FUNCTION app.audit_refuse_change();
CREATE TRIGGER audit_events_append_only_truncate BEFORE TRUNCATE ON app.audit_events
  FOR EACH STATEMENT EXECUTE FUNCTION app.audit_refuse_change();
CREATE TRIGGER platform_audit_events_append_only_row BEFORE UPDATE OR DELETE ON app.platform_audit_events
  FOR EACH ROW EXECUTE FUNCTION app.audit_refuse_change();
CREATE TRIGGER platform_audit_events_append_only_truncate BEFORE TRUNCATE ON app.platform_audit_events
  FOR EACH STATEMENT EXECUTE FUNCTION app.audit_refuse_change();

-- ALWAYS: they also fire in session_replication_role = replica sessions.
ALTER TABLE app.audit_events ENABLE ALWAYS TRIGGER audit_events_append_only_row;
ALTER TABLE app.audit_events ENABLE ALWAYS TRIGGER audit_events_append_only_truncate;
ALTER TABLE app.platform_audit_events ENABLE ALWAYS TRIGGER platform_audit_events_append_only_row;
ALTER TABLE app.platform_audit_events ENABLE ALWAYS TRIGGER platform_audit_events_append_only_truncate;

-- Hash version 1 (Technical Plan §2) -----------------------------------------

-- One field: 0x00 when null, else 0x01, its length (4 bytes, big-endian), its bytes.
CREATE FUNCTION app.audit_field_v1(b bytea) RETURNS bytea
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, app, pg_temp
AS $$
  SELECT CASE WHEN b IS NULL THEN '\x00'::bytea ELSE '\x01'::bytea || int4send(length(b)) || b END
$$;

CREATE FUNCTION app.audit_bytes_v1(
  chain uuid, seq bigint, recorded_at timestamptz, actor_kind text, actor_id uuid,
  on_behalf_of uuid, request_id text, action text, stage text, correlates_seq bigint,
  target_kind text, target_id uuid, reason text, details jsonb, prev_hash bytea
) RETURNS bytea
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, app, pg_temp
AS $$
  SELECT convert_to('humanagi.audit.v1', 'UTF8') || '\x00'::bytea
    || prev_hash
    || app.audit_field_v1(uuid_send(chain))
    || app.audit_field_v1(int8send(seq))
    || app.audit_field_v1(int8send((extract(epoch FROM recorded_at) * 1000000)::bigint))
    || app.audit_field_v1(convert_to(actor_kind, 'UTF8'))
    || app.audit_field_v1(uuid_send(actor_id))
    || app.audit_field_v1(uuid_send(on_behalf_of))
    || app.audit_field_v1(convert_to(request_id, 'UTF8'))
    || app.audit_field_v1(convert_to(action, 'UTF8'))
    || app.audit_field_v1(convert_to(stage, 'UTF8'))
    || app.audit_field_v1(int8send(correlates_seq))
    || app.audit_field_v1(convert_to(target_kind, 'UTF8'))
    || app.audit_field_v1(uuid_send(target_id))
    || app.audit_field_v1(convert_to(reason, 'UTF8'))
    || app.audit_field_v1(convert_to(details::text, 'UTF8'))
$$;

CREATE FUNCTION app.audit_hash_v1(
  chain uuid, seq bigint, recorded_at timestamptz, actor_kind text, actor_id uuid,
  on_behalf_of uuid, request_id text, action text, stage text, correlates_seq bigint,
  target_kind text, target_id uuid, reason text, details jsonb, prev_hash bytea
) RETURNS bytea
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, app, pg_temp
AS $$
  SELECT sha256(app.audit_bytes_v1(chain, seq, recorded_at, actor_kind, actor_id, on_behalf_of,
    request_id, action, stage, correlates_seq, target_kind, target_id, reason, details, prev_hash))
$$;

-- Write path (Technical Plan §4) ---------------------------------------------

CREATE FUNCTION app.audit_append(
  p_action text, p_stage text, p_correlates_seq bigint, p_target_kind text, p_target_id uuid,
  p_reason text, p_details jsonb
) RETURNS TABLE (out_seq bigint, out_hash bytea)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_tenant uuid := app.current_tenant();
  v_kind text := pg_catalog.current_setting('app.actor_kind', true);
  v_actor_text text := pg_catalog.current_setting('app.actor_id', true);
  v_actor uuid;
  v_obo uuid := NULLIF(pg_catalog.current_setting('app.on_behalf_of', true), '')::uuid;
  v_request text := pg_catalog.current_setting('app.request_id', true);
  v_head_seq bigint;
  v_head_hash bytea;
  v_seq bigint;
  v_at timestamptz := pg_catalog.clock_timestamp();
  v_details jsonb := coalesce(p_details, '{}'::jsonb);
  v_hash bytea;
BEGIN
  IF v_kind IS NULL OR v_kind NOT IN ('person', 'support', 'integration', 'worker', 'robot', 'system')
     OR (v_kind <> 'system' AND coalesce(v_actor_text, '') = '') THEN
    RAISE EXCEPTION 'audit actor not set' USING ERRCODE = 'P0001', HINT = 'humanagi:audit-actor';
  END IF;
  v_actor := CASE WHEN v_kind = 'system' THEN NULL ELSE v_actor_text::uuid END;
  IF v_kind = 'person' AND v_actor IS DISTINCT FROM app.current_person() THEN
    RAISE EXCEPTION 'audit actor is not the current person'
      USING ERRCODE = 'P0001', HINT = 'humanagi:audit-actor';
  END IF;
  IF p_correlates_seq IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM app.audit_events e
    WHERE e.tenant_id = v_tenant AND e.seq = p_correlates_seq
      AND e.stage = 'requested' AND e.action = p_action
  ) THEN
    RAISE EXCEPTION 'audit outcome has no request'
      USING ERRCODE = 'P0001', HINT = 'humanagi:audit-correlates';
  END IF;

  SELECT h.seq, h.hash INTO v_head_seq, v_head_hash
  FROM app.audit_heads h WHERE h.tenant_id = v_tenant FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'audit chain not opened' USING ERRCODE = 'P0001', HINT = 'humanagi:audit-chain';
  END IF;

  v_seq := v_head_seq + 1;
  v_hash := app.audit_hash_v1(v_tenant, v_seq, v_at, v_kind, v_actor, v_obo, v_request, p_action,
    p_stage, p_correlates_seq, p_target_kind, p_target_id, p_reason, v_details, v_head_hash);
  INSERT INTO app.audit_events (tenant_id, seq, hash_version, recorded_at, actor_kind, actor_id,
    on_behalf_of, request_id, action, stage, correlates_seq, target_kind, target_id, reason,
    details, prev_hash, hash)
  VALUES (v_tenant, v_seq, 1, v_at, v_kind, v_actor, v_obo, v_request, p_action, p_stage,
    p_correlates_seq, p_target_kind, p_target_id, p_reason, v_details, v_head_hash, v_hash);
  UPDATE app.audit_heads SET seq = v_seq, hash = v_hash WHERE tenant_id = v_tenant;
  RETURN QUERY SELECT v_seq, v_hash;
END
$$;
GRANT EXECUTE ON FUNCTION app.audit_append(text, text, bigint, text, uuid, text, jsonb) TO humanagi_tenant_rw;

-- Appends one platform row; the caller holds the platform head lock. Internal.
CREATE FUNCTION app.audit_platform_insert(
  p_action text, p_stage text, p_correlates_seq bigint, p_target_kind text, p_target_id uuid,
  p_reason text, p_details jsonb, p_actor_kind text, p_actor_id uuid, p_on_behalf_of uuid,
  p_request_id text
) RETURNS TABLE (out_seq bigint, out_hash bytea)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_head_seq bigint;
  v_head_hash bytea;
  v_seq bigint;
  v_at timestamptz := pg_catalog.clock_timestamp();
  v_details jsonb := coalesce(p_details, '{}'::jsonb);
  v_hash bytea;
BEGIN
  SELECT h.seq, h.hash INTO v_head_seq, v_head_hash FROM app.platform_audit_head h FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'audit chain not opened' USING ERRCODE = 'P0001', HINT = 'humanagi:audit-chain';
  END IF;
  v_seq := v_head_seq + 1;
  v_hash := app.audit_hash_v1(NULL, v_seq, v_at, p_actor_kind, p_actor_id, p_on_behalf_of,
    p_request_id, p_action, p_stage, p_correlates_seq, p_target_kind, p_target_id, p_reason,
    v_details, v_head_hash);
  INSERT INTO app.platform_audit_events (seq, hash_version, recorded_at, actor_kind, actor_id,
    on_behalf_of, request_id, action, stage, correlates_seq, target_kind, target_id, reason,
    details, prev_hash, hash)
  VALUES (v_seq, 1, v_at, p_actor_kind, p_actor_id, p_on_behalf_of, p_request_id, p_action,
    p_stage, p_correlates_seq, p_target_kind, p_target_id, p_reason, v_details, v_head_hash, v_hash);
  UPDATE app.platform_audit_head SET seq = v_seq, hash = v_hash WHERE id;
  RETURN QUERY SELECT v_seq, v_hash;
END
$$;

CREATE FUNCTION app.platform_audit_append(
  p_action text, p_stage text, p_correlates_seq bigint, p_target_kind text, p_target_id uuid,
  p_reason text, p_details jsonb, p_actor_kind text, p_actor_id uuid, p_on_behalf_of uuid,
  p_request_id text
) RETURNS TABLE (out_seq bigint, out_hash bytea)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
SET lock_timeout = '5s'
AS $$
BEGIN
  IF p_correlates_seq IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM app.platform_audit_events e
    WHERE e.seq = p_correlates_seq AND e.stage = 'requested' AND e.action = p_action
  ) THEN
    RAISE EXCEPTION 'audit outcome has no request'
      USING ERRCODE = 'P0001', HINT = 'humanagi:audit-correlates';
  END IF;
  RETURN QUERY SELECT * FROM app.audit_platform_insert(p_action, p_stage, p_correlates_seq,
    p_target_kind, p_target_id, p_reason, p_details, p_actor_kind, p_actor_id, p_on_behalf_of,
    p_request_id);
END
$$;
GRANT EXECUTE ON FUNCTION app.platform_audit_append(text, text, bigint, text, uuid, text, jsonb, text, uuid, uuid, text)
  TO humanagi_platform;

-- The one place the platform chain is created. No grants.
CREATE FUNCTION app.audit_init_platform_chain() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_at timestamptz := pg_catalog.clock_timestamp();
  v_zero bytea := pg_catalog.decode(pg_catalog.repeat('00', 32), 'hex');
  v_hash bytea;
BEGIN
  IF EXISTS (SELECT 1 FROM app.platform_audit_head) THEN
    RETURN;
  END IF;
  v_hash := app.audit_hash_v1(NULL, 1, v_at, 'system', NULL, NULL, 'audit:init',
    'audit.chain.opened', 'done', NULL, 'tenant', NULL, NULL, '{}'::jsonb, v_zero);
  INSERT INTO app.platform_audit_events (seq, hash_version, recorded_at, actor_kind, actor_id,
    on_behalf_of, request_id, action, stage, correlates_seq, target_kind, target_id, reason,
    details, prev_hash, hash)
  VALUES (1, 1, v_at, 'system', NULL, NULL, 'audit:init', 'audit.chain.opened', 'done', NULL,
    'tenant', NULL, NULL, '{}'::jsonb, v_zero, v_hash);
  INSERT INTO app.platform_audit_head (id, seq, hash) VALUES (true, 1, v_hash);
END
$$;

-- Opens a tenant chain, cross-anchored to the platform chain: the platform row
-- first (platform head locked first), then the tenant's row 1 linked to it.
CREATE FUNCTION app.audit_open_tenant_chain(
  p_tenant uuid, p_actor_kind text, p_actor_id uuid, p_request_id text
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_saved text := pg_catalog.current_setting('app.tenant_id', true);
  v_pseq bigint;
  v_phash bytea;
  v_at timestamptz;
  v_details jsonb;
  v_hash bytea;
BEGIN
  IF p_tenant IS NULL THEN
    RAISE EXCEPTION 'tenant ID required' USING ERRCODE = 'P0001', HINT = 'humanagi:audit-chain';
  END IF;
  IF EXISTS (
    SELECT 1 FROM app.platform_audit_events e
    WHERE e.action = 'audit.tenant_chain.opened' AND e.target_id = p_tenant
  ) THEN
    RAISE EXCEPTION 'audit chain already open' USING ERRCODE = 'P0001', HINT = 'humanagi:audit-chain';
  END IF;

  SELECT i.out_seq, i.out_hash INTO v_pseq, v_phash
  FROM app.audit_platform_insert('audit.tenant_chain.opened', 'done', NULL, 'tenant', p_tenant,
    NULL, '{}'::jsonb, p_actor_kind, p_actor_id, NULL, p_request_id) i;

  -- The tenant rows are under forced RLS, which binds the owner too.
  PERFORM pg_catalog.set_config('app.tenant_id', p_tenant::text, true);
  v_at := pg_catalog.clock_timestamp();
  v_details := pg_catalog.jsonb_build_object('opened_seq', v_pseq::text);
  v_hash := app.audit_hash_v1(p_tenant, 1, v_at, p_actor_kind, p_actor_id, NULL, p_request_id,
    'audit.chain.opened', 'done', NULL, 'tenant', p_tenant, NULL, v_details, v_phash);
  INSERT INTO app.audit_events (tenant_id, seq, hash_version, recorded_at, actor_kind, actor_id,
    on_behalf_of, request_id, action, stage, correlates_seq, target_kind, target_id, reason,
    details, prev_hash, hash)
  VALUES (p_tenant, 1, 1, v_at, p_actor_kind, p_actor_id, NULL, p_request_id, 'audit.chain.opened',
    'done', NULL, 'tenant', p_tenant, NULL, v_details, v_phash, v_hash);
  INSERT INTO app.audit_heads (tenant_id, seq, hash) VALUES (p_tenant, 1, v_hash);
  PERFORM pg_catalog.set_config('app.tenant_id', coalesce(v_saved, ''), true);
END
$$;
GRANT EXECUTE ON FUNCTION app.audit_open_tenant_chain(uuid, text, uuid, text) TO humanagi_platform;

-- Opens a chain for every tenant that has none. No grants: the data step below
-- and the tests (as the superuser) call it.
CREATE FUNCTION app.audit_open_missing_chains() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_id uuid;
BEGIN
  FOR v_id IN
    SELECT t.id FROM app.tenants t
    WHERE NOT EXISTS (
      SELECT 1 FROM app.platform_audit_events e
      WHERE e.action = 'audit.tenant_chain.opened' AND e.target_id = t.id
    )
    ORDER BY t.id
  LOOP
    PERFORM app.audit_open_tenant_chain(v_id, 'system', NULL, 'migration:20261214000000');
  END LOOP;
END
$$;

-- Verification status (Technical Plan §4): three rules. broken is never set
-- back to ok; broken_at_seq only goes down; verified_seq never goes backwards.
CREATE FUNCTION app.audit_record_status(
  p_verified_seq bigint, p_state text, p_broken_at_seq bigint, p_broken_reason text
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_tenant uuid := app.current_tenant();
  v_state text;
  v_broken_at bigint;
BEGIN
  SELECT h.state, h.broken_at_seq INTO v_state, v_broken_at
  FROM app.audit_heads h WHERE h.tenant_id = v_tenant FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'audit chain not opened' USING ERRCODE = 'P0001', HINT = 'humanagi:audit-chain';
  END IF;
  IF v_state = 'broken' AND p_state = 'ok' THEN
    RAISE EXCEPTION 'audit status cannot go from broken to ok'
      USING ERRCODE = 'P0001', HINT = 'humanagi:audit-status';
  END IF;
  IF p_state = 'broken' AND v_broken_at IS NOT NULL AND p_broken_at_seq > v_broken_at THEN
    RAISE EXCEPTION 'audit broken_at_seq only goes down'
      USING ERRCODE = 'P0001', HINT = 'humanagi:audit-status';
  END IF;
  UPDATE app.audit_heads h SET
    verified_seq = greatest(h.verified_seq, coalesce(p_verified_seq, h.verified_seq)),
    verified_at = pg_catalog.now(),
    state = p_state,
    broken_at_seq = CASE WHEN p_state = 'broken' THEN coalesce(p_broken_at_seq, h.broken_at_seq)
                         ELSE h.broken_at_seq END,
    broken_reason = CASE WHEN p_state = 'broken' THEN coalesce(p_broken_reason, h.broken_reason)
                         ELSE h.broken_reason END
  WHERE h.tenant_id = v_tenant;
END
$$;
GRANT EXECUTE ON FUNCTION app.audit_record_status(bigint, text, bigint, text) TO humanagi_tenant_rw;

CREATE FUNCTION app.platform_audit_record_status(
  p_verified_seq bigint, p_state text, p_broken_at_seq bigint, p_broken_reason text
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_state text;
  v_broken_at bigint;
BEGIN
  SELECT h.state, h.broken_at_seq INTO v_state, v_broken_at FROM app.platform_audit_head h FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'audit chain not opened' USING ERRCODE = 'P0001', HINT = 'humanagi:audit-chain';
  END IF;
  IF v_state = 'broken' AND p_state = 'ok' THEN
    RAISE EXCEPTION 'audit status cannot go from broken to ok'
      USING ERRCODE = 'P0001', HINT = 'humanagi:audit-status';
  END IF;
  IF p_state = 'broken' AND v_broken_at IS NOT NULL AND p_broken_at_seq > v_broken_at THEN
    RAISE EXCEPTION 'audit broken_at_seq only goes down'
      USING ERRCODE = 'P0001', HINT = 'humanagi:audit-status';
  END IF;
  UPDATE app.platform_audit_head h SET
    verified_seq = greatest(h.verified_seq, coalesce(p_verified_seq, h.verified_seq)),
    verified_at = pg_catalog.now(),
    state = p_state,
    broken_at_seq = CASE WHEN p_state = 'broken' THEN coalesce(p_broken_at_seq, h.broken_at_seq)
                         ELSE h.broken_at_seq END,
    broken_reason = CASE WHEN p_state = 'broken' THEN coalesce(p_broken_reason, h.broken_reason)
                         ELSE h.broken_reason END
  WHERE h.id;
END
$$;
GRANT EXECUTE ON FUNCTION app.platform_audit_record_status(bigint, text, bigint, text) TO humanagi_api;

-- Reads for the anchor runner and the verifier -------------------------------

CREATE FUNCTION app.audit_chain_status()
RETURNS TABLE (out_seq bigint, out_hash bytea, out_verified_seq bigint, out_verified_at timestamptz,
  out_state text, out_broken_at_seq bigint, out_broken_reason text)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
BEGIN
  RETURN QUERY SELECT h.seq, h.hash, h.verified_seq, h.verified_at, h.state, h.broken_at_seq,
    h.broken_reason
  FROM app.audit_heads h WHERE h.tenant_id = app.current_tenant();
END
$$;
GRANT EXECUTE ON FUNCTION app.audit_chain_status() TO humanagi_tenant_rw;

CREATE FUNCTION app.platform_audit_status()
RETURNS TABLE (out_seq bigint, out_hash bytea, out_verified_seq bigint, out_verified_at timestamptz,
  out_state text, out_broken_at_seq bigint, out_broken_reason text)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
BEGIN
  RETURN QUERY SELECT h.seq, h.hash, h.verified_seq, h.verified_at, h.state, h.broken_at_seq,
    h.broken_reason
  FROM app.platform_audit_head h;
END
$$;
GRANT EXECUTE ON FUNCTION app.platform_audit_status() TO humanagi_api;

-- Every chain: tenants, and targets of the platform's chain-opened rows, so a
-- tenant row deleted later never hides its chain. IDs and sequence numbers only.
CREATE FUNCTION app.audit_chains()
RETURNS TABLE (out_tenant_id uuid, out_in_tenants boolean, out_opened_seq bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
BEGIN
  RETURN QUERY
  SELECT x.id,
    EXISTS (SELECT 1 FROM app.tenants t WHERE t.id = x.id),
    (SELECT min(e.seq) FROM app.platform_audit_events e
     WHERE e.action = 'audit.tenant_chain.opened' AND e.target_id = x.id)
  FROM (
    SELECT t.id FROM app.tenants t
    UNION
    SELECT e.target_id FROM app.platform_audit_events e
    WHERE e.action = 'audit.tenant_chain.opened' AND e.target_id IS NOT NULL
  ) x
  ORDER BY x.id;
END
$$;
GRANT EXECUTE ON FUNCTION app.audit_chains() TO humanagi_api;

-- Platform rows for the verifier, with the casts the TypeScript hash needs
-- (Technical Plan §8).
CREATE FUNCTION app.platform_audit_page(p_after_seq bigint, p_limit int)
RETURNS TABLE (out_seq text, out_hash_version smallint, out_recorded_at_us text,
  out_actor_kind text, out_actor_id uuid, out_on_behalf_of uuid, out_request_id text,
  out_action text, out_stage text, out_correlates_seq text, out_target_kind text,
  out_target_id uuid, out_reason text, out_details_text text, out_prev_hash bytea, out_hash bytea)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
BEGIN
  RETURN QUERY
  SELECT e.seq::text, e.hash_version, ((extract(epoch FROM e.recorded_at) * 1000000)::bigint)::text,
    e.actor_kind, e.actor_id, e.on_behalf_of, e.request_id, e.action, e.stage,
    e.correlates_seq::text, e.target_kind, e.target_id, e.reason, e.details::text, e.prev_hash,
    e.hash
  FROM app.platform_audit_events e
  WHERE e.seq > p_after_seq
  ORDER BY e.seq
  LIMIT least(greatest(p_limit, 1), 1000);
END
$$;
GRANT EXECUTE ON FUNCTION app.platform_audit_page(bigint, int) TO humanagi_api;

CREATE FUNCTION app.platform_audit_rows_at(p_seqs bigint[])
RETURNS TABLE (out_seq bigint, out_hash bytea)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
BEGIN
  RETURN QUERY SELECT e.seq, e.hash FROM app.platform_audit_events e WHERE e.seq = ANY (p_seqs);
END
$$;
GRANT EXECUTE ON FUNCTION app.platform_audit_rows_at(bigint[]) TO humanagi_api;

RESET ROLE;

-- data step: the platform chain, then a chain for every existing tenant
-- (ADR-0037 T6: after RESET ROLE, as postgres).
SELECT app.audit_init_platform_chain();
SELECT app.audit_open_missing_chains();

-- migrate:down
-- Forward-only (ADR-0025): dbmate requires this marker; the section stays empty.
