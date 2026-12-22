-- The job queue (F-20a, build phase P2; design docs/designs/F-20a-worker-runtime.md
-- §§ 4–6; ADR-0050, ADR-0051). Two tables and twelve definer functions:
--   app.job_slots  one row per job: tenant, queue, state, clocks, attempts,
--                  lease token, unique key, correlation ID, dead reason; no
--                  payload; OUTSIDE row-level security, reached only through
--                  the definer functions below (ADR-0051's recorded relaxation
--                  of T2: no grants, owner-defined functions only, no payload
--                  out of the cross-tenant functions)
--   app.jobs       the payload and the last error, under forced row-level
--                  security; deleted with its slot by the foreign key's cascade
-- Constants (ADR-0050): a 300 s lease, 4 attempts, retry delays of
-- 30 s × 2^(n−1) ±20 % (capped at 10 min), a 24 h default deadline, completed
-- jobs deleted after 7 days, dead jobs kept.
-- migrate:up

SET LOCAL ROLE humanagi_owner;

CREATE TABLE app.job_slots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  queue text NOT NULL CHECK (length(queue) <= 100 AND queue ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$'),
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'active', 'completed', 'dead')),
  attempts smallint NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 4),
  run_after timestamptz NOT NULL DEFAULT now(),
  lease_until timestamptz,
  lease_token uuid,
  expires_at timestamptz NOT NULL,
  unique_key text CHECK (unique_key IS NULL OR length(unique_key) BETWEEN 1 AND 200),
  correlation_id text NOT NULL CHECK (length(correlation_id) BETWEEN 1 AND 128),
  dead_reason text CHECK (dead_reason IN ('failed', 'permanent', 'expired', 'lease_lapsed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz,
  UNIQUE (tenant_id, id),
  CONSTRAINT job_slots_lease CHECK ((state = 'active') = (lease_token IS NOT NULL AND lease_until IS NOT NULL)),
  CONSTRAINT job_slots_dead CHECK ((state = 'dead') = (dead_reason IS NOT NULL)),
  CONSTRAINT job_slots_finished CHECK ((state IN ('completed', 'dead')) = (finished_at IS NOT NULL))
) WITH (fillfactor = 80, autovacuum_vacuum_scale_factor = 0.05);
CREATE INDEX job_slots_claim ON app.job_slots (queue, run_after) WHERE state = 'queued';
CREATE INDEX job_slots_lease ON app.job_slots (lease_until) WHERE state = 'active';
CREATE UNIQUE INDEX job_slots_unique_key ON app.job_slots (tenant_id, queue, unique_key)
  WHERE unique_key IS NOT NULL AND state IN ('queued', 'active');
CREATE INDEX job_slots_completed ON app.job_slots (finished_at) WHERE state = 'completed';
COMMENT ON TABLE app.job_slots IS
  'F-20a, ADR-0050/ADR-0051: job scheduling state outside row-level security; no grants, reached only through owner-defined SECURITY DEFINER functions; never holds a payload or an error text.';

CREATE TABLE app.jobs (
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  id uuid NOT NULL,
  queue text NOT NULL,
  data jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object' AND octet_length(data::text) <= 65536),
  last_error text CHECK (last_error IS NULL OR length(last_error) <= 2000),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, id) REFERENCES app.job_slots (tenant_id, id) ON DELETE CASCADE
);
ALTER TABLE app.jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.jobs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.jobs FOR ALL
  TO humanagi_tenant_rw, humanagi_owner, humanagi_worker_rw
  USING (tenant_id = (SELECT app.current_tenant()))
  WITH CHECK (tenant_id = (SELECT app.current_tenant()));

-- The retry delay before the jitter: 30 s × 2^(n−1), at most 10 minutes.
CREATE FUNCTION app.job_retry_delay(p_attempts integer) RETURNS interval
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, app, pg_temp
AS $$
  SELECT least(interval '10 minutes',
    pg_catalog.make_interval(secs => 30 * pg_catalog.power(2, greatest(p_attempts, 1) - 1)))
$$;
REVOKE ALL ON FUNCTION app.job_retry_delay(integer) FROM PUBLIC;

-- Adds a job in the caller's tenant transaction (rule 11). Options:
-- uniqueKey (1–200 characters; a duplicate of an unfinished job adds nothing
-- and returns NULL) and expireInSeconds (60–604,800, default 86,400).
CREATE FUNCTION app.job_enqueue(p_queue text, p_data jsonb, p_opts jsonb DEFAULT '{}')
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_tenant uuid := app.current_tenant();
  v_request text := pg_catalog.current_setting('app.request_id', true);
  v_opts jsonb := coalesce(p_opts, '{}');
  v_key text;
  v_expire integer := 86400;
  v_id uuid := pg_catalog.gen_random_uuid();
BEGIN
  IF v_request IS NULL OR v_request = '' THEN
    RAISE EXCEPTION 'request context not set'
      USING ERRCODE = 'P0001', HINT = 'humanagi:tenant-context';
  END IF;
  IF p_queue IS NULL OR pg_catalog.length(p_queue) > 100
     OR p_queue !~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$' THEN
    RAISE EXCEPTION 'not a queue name: %', p_queue USING ERRCODE = '22023';
  END IF;
  IF p_data IS NULL OR pg_catalog.jsonb_typeof(p_data) <> 'object' THEN
    RAISE EXCEPTION 'job data must be a JSON object' USING ERRCODE = '22023';
  END IF;
  IF pg_catalog.jsonb_typeof(v_opts) <> 'object' OR EXISTS (
       SELECT 1 FROM pg_catalog.jsonb_object_keys(v_opts) k
       WHERE k NOT IN ('uniqueKey', 'expireInSeconds')) THEN
    RAISE EXCEPTION 'unknown job option' USING ERRCODE = '22023';
  END IF;
  IF v_opts ? 'uniqueKey' THEN
    IF pg_catalog.jsonb_typeof(v_opts -> 'uniqueKey') <> 'string' THEN
      RAISE EXCEPTION 'uniqueKey must be a string' USING ERRCODE = '22023';
    END IF;
    v_key := v_opts ->> 'uniqueKey';
    IF pg_catalog.length(v_key) NOT BETWEEN 1 AND 200 THEN
      RAISE EXCEPTION 'uniqueKey must be 1 to 200 characters' USING ERRCODE = '22023';
    END IF;
  END IF;
  IF v_opts ? 'expireInSeconds' THEN
    IF pg_catalog.jsonb_typeof(v_opts -> 'expireInSeconds') <> 'number'
       OR (v_opts ->> 'expireInSeconds') !~ '^[0-9]+$' THEN
      RAISE EXCEPTION 'expireInSeconds must be a whole number' USING ERRCODE = '22023';
    END IF;
    v_expire := (v_opts ->> 'expireInSeconds')::integer;
    IF v_expire NOT BETWEEN 60 AND 604800 THEN
      RAISE EXCEPTION 'expireInSeconds must be 60 to 604800' USING ERRCODE = '22023';
    END IF;
  END IF;

  INSERT INTO app.job_slots (id, tenant_id, queue, expires_at, unique_key, correlation_id)
  VALUES (v_id, v_tenant, p_queue, pg_catalog.now() + pg_catalog.make_interval(secs => v_expire),
          v_key, v_request)
  ON CONFLICT (tenant_id, queue, unique_key)
    WHERE unique_key IS NOT NULL AND state IN ('queued', 'active')
    DO NOTHING;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  INSERT INTO app.jobs (tenant_id, id, queue, data) VALUES (v_tenant, v_id, p_queue, p_data);
  RETURN v_id;
END
$$;
REVOKE ALL ON FUNCTION app.job_enqueue(text, jsonb, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.job_enqueue(text, jsonb, jsonb) TO humanagi_tenant_rw, humanagi_worker_rw;

-- Claims the oldest due job in p_queues, across tenants: a queued job whose
-- retry delay has passed, or an active one whose lease lapsed with attempts
-- left; never past its deadline. Counts the attempt, issues a new lease token.
-- Returns no payload (ADR-0051, limit 3).
CREATE FUNCTION app.job_claim(p_queues text[])
RETURNS TABLE (out_job_id uuid, out_tenant_id uuid, out_queue text, out_attempt smallint,
               out_lease_token uuid, out_lease_until timestamptz, out_correlation_id text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_queued uuid;
  v_queued_at timestamptz;
  v_lapsed uuid;
  v_lapsed_at timestamptz;
  v_pick uuid;
BEGIN
  SELECT s.id, s.run_after INTO v_queued, v_queued_at
  FROM app.job_slots s
  WHERE s.state = 'queued' AND s.queue = ANY (p_queues)
    AND s.run_after <= pg_catalog.now() AND s.expires_at > pg_catalog.now()
  ORDER BY s.run_after
  LIMIT 1
  FOR UPDATE SKIP LOCKED;

  SELECT s.id, s.lease_until INTO v_lapsed, v_lapsed_at
  FROM app.job_slots s
  WHERE s.state = 'active' AND s.queue = ANY (p_queues)
    AND s.lease_until < pg_catalog.now() AND s.attempts < 4 AND s.expires_at > pg_catalog.now()
  ORDER BY s.lease_until
  LIMIT 1
  FOR UPDATE SKIP LOCKED;

  IF v_queued IS NULL AND v_lapsed IS NULL THEN
    RETURN;
  ELSIF v_lapsed IS NULL OR (v_queued IS NOT NULL AND v_queued_at <= v_lapsed_at) THEN
    v_pick := v_queued;
  ELSE
    v_pick := v_lapsed;
  END IF;

  RETURN QUERY
  UPDATE app.job_slots s
  SET state = 'active',
      attempts = s.attempts + 1,
      lease_token = pg_catalog.gen_random_uuid(),
      lease_until = pg_catalog.now() + interval '300 seconds',
      started_at = coalesce(s.started_at, pg_catalog.now())
  WHERE s.id = v_pick
  RETURNING s.id, s.tenant_id, s.queue, s.attempts, s.lease_token, s.lease_until, s.correlation_id;
END
$$;
REVOKE ALL ON FUNCTION app.job_claim(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.job_claim(text[]) TO humanagi_worker;

-- The payload of a job this caller holds: active, with this token, in the
-- current tenant. Anything else raises stale_lease.
CREATE FUNCTION app.job_payload(p_job uuid, p_token uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_tenant uuid := app.current_tenant();
  v_data jsonb;
BEGIN
  PERFORM 1 FROM app.job_slots s
  WHERE s.id = p_job AND s.tenant_id = v_tenant AND s.state = 'active' AND s.lease_token = p_token;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'stale lease on job %', p_job USING ERRCODE = 'P0001', HINT = 'humanagi:stale-lease';
  END IF;
  SELECT j.data INTO v_data FROM app.jobs j WHERE j.tenant_id = v_tenant AND j.id = p_job;
  RETURN v_data;
END
$$;
REVOKE ALL ON FUNCTION app.job_payload(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.job_payload(uuid, uuid) TO humanagi_worker_rw;

-- Extends the lease by 300 s; stale_lease when another worker owns the job.
CREATE FUNCTION app.job_extend(p_job uuid, p_token uuid) RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_until timestamptz;
BEGIN
  UPDATE app.job_slots s
  SET lease_until = pg_catalog.now() + interval '300 seconds'
  WHERE s.id = p_job AND s.tenant_id = app.current_tenant() AND s.state = 'active'
    AND s.lease_token = p_token
  RETURNING s.lease_until INTO v_until;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'stale lease on job %', p_job USING ERRCODE = 'P0001', HINT = 'humanagi:stale-lease';
  END IF;
  RETURN v_until;
END
$$;
REVOKE ALL ON FUNCTION app.job_extend(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.job_extend(uuid, uuid) TO humanagi_worker_rw;

-- The first statement of an attempt's result transaction (RV1): locks the
-- slot, checks the token and completes the job, so the results written after
-- it commit with the completion or not at all.
CREATE FUNCTION app.job_complete(p_job uuid, p_token uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_token uuid;
  v_state text;
BEGIN
  SELECT s.lease_token, s.state INTO v_token, v_state
  FROM app.job_slots s
  WHERE s.id = p_job AND s.tenant_id = app.current_tenant()
  FOR UPDATE;
  IF NOT FOUND OR v_state <> 'active' OR v_token IS DISTINCT FROM p_token THEN
    RAISE EXCEPTION 'stale lease on job %', p_job USING ERRCODE = 'P0001', HINT = 'humanagi:stale-lease';
  END IF;
  UPDATE app.job_slots s
  SET state = 'completed', finished_at = pg_catalog.now(), lease_token = NULL, lease_until = NULL
  WHERE s.id = p_job;
END
$$;
REVOKE ALL ON FUNCTION app.job_complete(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.job_complete(uuid, uuid) TO humanagi_worker_rw;

-- Records a failed attempt: dead when permanent or out of attempts, else back
-- to queued after the retry delay (±20 %). A stale token changes nothing.
CREATE FUNCTION app.job_fail(p_job uuid, p_token uuid, p_error text, p_permanent boolean)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_tenant uuid := app.current_tenant();
  v_attempts smallint;
BEGIN
  SELECT s.attempts INTO v_attempts
  FROM app.job_slots s
  WHERE s.id = p_job AND s.tenant_id = v_tenant AND s.state = 'active' AND s.lease_token = p_token
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  IF coalesce(p_permanent, false) OR v_attempts >= 4 THEN
    UPDATE app.job_slots s
    SET state = 'dead', dead_reason = CASE WHEN coalesce(p_permanent, false) THEN 'permanent' ELSE 'failed' END,
        finished_at = pg_catalog.now(), lease_token = NULL, lease_until = NULL
    WHERE s.id = p_job;
  ELSE
    UPDATE app.job_slots s
    SET state = 'queued', lease_token = NULL, lease_until = NULL,
        run_after = pg_catalog.now()
          + app.job_retry_delay(v_attempts) * (0.8 + 0.4 * pg_catalog.random())
    WHERE s.id = p_job;
  END IF;
  UPDATE app.jobs j
  SET last_error = pg_catalog.left(coalesce(p_error, ''), 2000)
  WHERE j.tenant_id = v_tenant AND j.id = p_job;
END
$$;
REVOKE ALL ON FUNCTION app.job_fail(uuid, uuid, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.job_fail(uuid, uuid, text, boolean) TO humanagi_worker_rw;

-- Gives a job back on a graceful stop and refunds its attempt. A stale token
-- changes nothing.
CREATE FUNCTION app.job_release(p_job uuid, p_token uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
BEGIN
  UPDATE app.job_slots s
  SET state = 'queued', attempts = greatest(s.attempts - 1, 0),
      run_after = pg_catalog.now(), lease_token = NULL, lease_until = NULL
  WHERE s.id = p_job AND s.tenant_id = app.current_tenant() AND s.state = 'active'
    AND s.lease_token = p_token;
END
$$;
REVOKE ALL ON FUNCTION app.job_release(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.job_release(uuid, uuid) TO humanagi_worker_rw;

-- A job's state, for the current tenant only (features' sweeps, brief #14).
CREATE FUNCTION app.job_state(p_job uuid)
RETURNS TABLE (out_state text, out_dead_reason text, out_attempts smallint)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
  SELECT s.state, s.dead_reason, s.attempts
  FROM app.job_slots s
  WHERE s.id = p_job AND s.tenant_id = app.current_tenant()
$$;
REVOKE ALL ON FUNCTION app.job_state(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.job_state(uuid) TO humanagi_tenant_rw, humanagi_worker_rw;

-- The cleanup loop's tick, across tenants, one session at a time: jobs past
-- their deadline become dead (expired); active jobs whose lease lapsed with no
-- attempts left become dead (lease_lapsed); completed jobs older than 7 days
-- are deleted with their payloads (at most 10,000 a tick). Dead jobs are never
-- deleted here. Returns the jobs it made dead, without payloads or errors.
CREATE FUNCTION app.job_cleanup() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_expired jsonb;
  v_lapsed jsonb;
  v_deleted integer;
BEGIN
  IF NOT pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended('humanagi.jobs.cleanup', 0)) THEN
    RETURN '{"skipped": true}'::jsonb;
  END IF;

  WITH dead AS (
    UPDATE app.job_slots s
    SET state = 'dead', dead_reason = 'expired', finished_at = pg_catalog.now(),
        lease_token = NULL, lease_until = NULL
    WHERE (s.state = 'queued' AND s.expires_at < pg_catalog.now())
       OR (s.state = 'active' AND s.lease_until < pg_catalog.now() AND s.expires_at < pg_catalog.now())
    RETURNING s.id, s.tenant_id, s.queue, s.correlation_id
  )
  SELECT coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
           'job_id', d.id, 'tenant_id', d.tenant_id, 'queue', d.queue,
           'correlation_id', d.correlation_id) ORDER BY d.id), '[]'::jsonb)
  INTO v_expired FROM dead d;

  WITH dead AS (
    UPDATE app.job_slots s
    SET state = 'dead', dead_reason = 'lease_lapsed', finished_at = pg_catalog.now(),
        lease_token = NULL, lease_until = NULL
    WHERE s.state = 'active' AND s.lease_until < pg_catalog.now() AND s.attempts >= 4
    RETURNING s.id, s.tenant_id, s.queue, s.correlation_id
  )
  SELECT coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
           'job_id', d.id, 'tenant_id', d.tenant_id, 'queue', d.queue,
           'correlation_id', d.correlation_id) ORDER BY d.id), '[]'::jsonb)
  INTO v_lapsed FROM dead d;

  WITH gone AS (
    DELETE FROM app.job_slots s
    WHERE s.id IN (
      SELECT o.id FROM app.job_slots o
      WHERE o.state = 'completed' AND o.finished_at < pg_catalog.now() - interval '7 days'
      ORDER BY o.finished_at
      LIMIT 10000)
    RETURNING 1
  )
  SELECT pg_catalog.count(*) INTO v_deleted FROM gone;

  RETURN pg_catalog.jsonb_build_object('expired', v_expired, 'lease_lapsed', v_lapsed,
                                       'deleted', v_deleted);
END
$$;
REVOKE ALL ON FUNCTION app.job_cleanup() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.job_cleanup() TO humanagi_worker;

-- The stats loop's tick, across tenants, one session at a time: per queue,
-- the current counts by state, completed and dead in the last 60 s, and the
-- age of the oldest due job. Nothing when another session holds the lock.
CREATE FUNCTION app.job_stats()
RETURNS TABLE (out_queue text, out_queued bigint, out_active bigint, out_dead_total bigint,
               out_completed_60s bigint, out_dead_60s bigint, out_oldest_due_s double precision)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended('humanagi.jobs.stats', 0)) THEN
    RETURN;
  END IF;
  RETURN QUERY
  SELECT s.queue,
         pg_catalog.count(*) FILTER (WHERE s.state = 'queued'),
         pg_catalog.count(*) FILTER (WHERE s.state = 'active'),
         pg_catalog.count(*) FILTER (WHERE s.state = 'dead'),
         pg_catalog.count(*) FILTER (WHERE s.state = 'completed'
                                       AND s.finished_at >= pg_catalog.now() - interval '60 seconds'),
         pg_catalog.count(*) FILTER (WHERE s.state = 'dead'
                                       AND s.finished_at >= pg_catalog.now() - interval '60 seconds'),
         coalesce(pg_catalog.max(pg_catalog.date_part('epoch', pg_catalog.now() - s.run_after))
                    FILTER (WHERE s.state = 'queued' AND s.run_after <= pg_catalog.now()), 0)
  FROM app.job_slots s
  GROUP BY s.queue
  ORDER BY s.queue;
END
$$;
REVOKE ALL ON FUNCTION app.job_stats() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.job_stats() TO humanagi_worker;

-- The current tenant's audit chain head, or 0: the worker's audit check reads
-- it at the start of a transaction and before commit (ADR-0051).
CREATE FUNCTION app.audit_head_seq() RETURNS bigint -- audit-reviewed: F-20a, the worker's audit check reads the chain head (ADR-0051)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
  SELECT coalesce((SELECT h.seq FROM app.audit_heads h WHERE h.tenant_id = app.current_tenant()), 0) -- audit-reviewed: F-20a, the worker's audit check reads the chain head (ADR-0051)
$$;
REVOKE ALL ON FUNCTION app.audit_head_seq() FROM PUBLIC; -- audit-reviewed: F-20a, the worker's audit check reads the chain head (ADR-0051)
GRANT EXECUTE ON FUNCTION app.audit_head_seq() TO humanagi_worker_rw; -- audit-reviewed: F-20a, the worker's audit check reads the chain head (ADR-0051)

RESET ROLE;

-- migrate:down
-- Forward-only (ADR-0025): dbmate requires this marker; the section stays empty.
