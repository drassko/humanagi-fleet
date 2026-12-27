-- F-16 route planning engine, phase P2 (docs/designs/F-16-route-planning-engine.md, plan item 21).
--   table         route_plans (one row per plan request; forced RLS; a column UPDATE grant for
--                 superseding)
--   functions     route_plan_finish (the plan job's result), route_plan_sweep (closes plans whose
--                 job ended without a result; deletes finished plans after 7 days), job_facts (a
--                 plan job's facts for the sweep, no error text), job_queue_depth and
--                 job_queue_depth_tenant (counts for api's caps)
-- migrate:up

SET LOCAL ROLE humanagi_owner;

-- A plan request and, once its job ran, its result (TP §8, §10). Short-lived: F-17 copies a plan
-- into a route version; finished plans are deleted after 7 days by the sweep.
CREATE TABLE app.route_plans (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  site_id uuid NOT NULL,
  map_id uuid NOT NULL,
  version_id uuid NOT NULL,
  robot_model_id uuid NOT NULL REFERENCES app.robot_models (id),
  requested_by uuid NOT NULL REFERENCES app.persons (id),
  requested_at timestamptz NOT NULL DEFAULT now(),
  request jsonb NOT NULL CHECK (jsonb_typeof(request) = 'object'),
  state text NOT NULL CHECK (state IN ('pending', 'ok', 'ok_with_warnings', 'infeasible', 'failed')),
  reason text,
  detail jsonb,
  result jsonb CHECK (result IS NULL OR jsonb_typeof(result) = 'object'),
  finished_at timestamptz,
  job_id uuid NOT NULL,
  FOREIGN KEY (tenant_id, site_id) REFERENCES app.sites (tenant_id, id),
  FOREIGN KEY (tenant_id, version_id) REFERENCES app.map_versions (tenant_id, id),
  CONSTRAINT route_plans_reason CHECK (
    (state IN ('pending', 'ok', 'ok_with_warnings') AND reason IS NULL)
    OR (state = 'infeasible' AND reason IN ('no_home', 'no_reachable_stops', 'graph_too_large'))
    OR (state = 'failed' AND reason IN ('superseded', 'bad_input', 'tables_failed', 'engine_error',
                                         'timeout', 'internal_error', 'busy', 'worker_lost',
                                         'job_missing'))),
  CONSTRAINT route_plans_detail CHECK ((detail IS NOT NULL) = coalesce(reason = 'bad_input', false)),
  CONSTRAINT route_plans_finished CHECK ((state = 'pending') = (finished_at IS NULL))
);
CREATE INDEX route_plans_site ON app.route_plans (tenant_id, site_id, requested_at DESC);
CREATE INDEX route_plans_pending ON app.route_plans (state, requested_at) WHERE state = 'pending';
CREATE INDEX route_plans_requester ON app.route_plans (tenant_id, requested_by, site_id)
  WHERE state = 'pending';
ALTER TABLE app.route_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.route_plans FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.route_plans FOR ALL
  TO humanagi_tenant_rw, humanagi_owner, humanagi_worker_rw
  USING (tenant_id = (SELECT app.current_tenant())) WITH CHECK (tenant_id = (SELECT app.current_tenant()));
GRANT SELECT, INSERT ON app.route_plans TO humanagi_tenant_rw;
-- api supersedes the requester's own pending plans (TP §8 step 2).
GRANT UPDATE (state, reason, finished_at) ON app.route_plans TO humanagi_tenant_rw;
GRANT SELECT ON app.route_plans TO humanagi_worker_rw;

-- Closes a pending plan with its result (TP §8): per outcome, ok and ok_with_warnings carry a
-- result and no reason; infeasible a result and a reason; failed no result, a reason, and a
-- detail only for bad_input. Writes and publishes site.route_plan.finished only while the row is
-- pending; returns whether it wrote.
CREATE FUNCTION app.route_plan_finish(p_plan uuid, p_outcome text, p_result jsonb, p_reason text,
    p_detail jsonb) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_tenant uuid := app.current_tenant();
  v_site uuid;
BEGIN
  IF p_outcome IN ('ok', 'ok_with_warnings') THEN
    IF p_result IS NULL OR p_reason IS NOT NULL OR p_detail IS NOT NULL THEN
      RAISE EXCEPTION 'an ok plan has a result and no reason' USING ERRCODE = '22023';
    END IF;
  ELSIF p_outcome = 'infeasible' THEN
    IF p_result IS NULL OR p_reason IS NULL OR p_detail IS NOT NULL THEN
      RAISE EXCEPTION 'an infeasible plan has a result and a reason' USING ERRCODE = '22023';
    END IF;
  ELSIF p_outcome = 'failed' THEN
    IF p_result IS NOT NULL OR p_reason IS NULL
       OR ((p_detail IS NOT NULL) <> (p_reason = 'bad_input')) THEN
      RAISE EXCEPTION 'a failed plan has a reason, no result, and a detail only for bad_input'
        USING ERRCODE = '22023';
    END IF;
  ELSE
    RAISE EXCEPTION 'unknown outcome' USING ERRCODE = '22023';
  END IF;
  UPDATE app.route_plans
  SET state = p_outcome, result = p_result, reason = p_reason, detail = p_detail, finished_at = now()
  WHERE id = p_plan AND tenant_id = v_tenant AND state = 'pending'
  RETURNING site_id INTO v_site;
  IF v_site IS NULL THEN
    RETURN false;
  END IF;
  PERFORM pg_notify('hf_live_site', jsonb_build_object(
    'v', 1, 'type', 'site.route_plan.finished', 'tenantId', v_tenant, 'siteId', v_site,
    'planId', p_plan, 'at', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text);
  RETURN true;
END
$$;
REVOKE ALL ON FUNCTION app.route_plan_finish(uuid, text, jsonb, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.route_plan_finish(uuid, text, jsonb, text, jsonb) TO humanagi_worker_rw;

-- A job's facts for the plan sweep (TP §8): state, dead reason, deadline, lease, and whether its
-- last failure was the plan slot's run limit; never the error text (ADR-0050 rule 11). The
-- current tenant's jobs only, as app.job_state (ADR-0051 §2 limit 4). No grantee: only
-- app.route_plan_sweep calls it.
CREATE FUNCTION app.job_facts(p_job uuid)
RETURNS TABLE (out_state text, out_dead_reason text, out_expires_at timestamptz,
               out_lease_until timestamptz, out_failure_kind text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
  SELECT s.state, s.dead_reason, s.expires_at, s.lease_until,
         CASE WHEN j.last_error = 'run_limit' THEN 'run_limit' ELSE 'other' END
  FROM app.job_slots s
  LEFT JOIN app.jobs j ON j.tenant_id = s.tenant_id AND j.id = s.id
  WHERE s.id = p_job AND s.tenant_id = app.current_tenant()
$$;
REVOKE ALL ON FUNCTION app.job_facts(uuid) FROM PUBLIC;

-- Queued and active jobs of a queue, install-wide (api's planning-busy cap; TP §8 step 3). A
-- count only (ADR-0051 §2 limit 3; the 429 already reveals it).
CREATE FUNCTION app.job_queue_depth(p_queue text) RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
  SELECT count(*)::integer FROM app.job_slots s
  WHERE s.queue = p_queue AND s.state IN ('queued', 'active')
$$;
REVOKE ALL ON FUNCTION app.job_queue_depth(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.job_queue_depth(text) TO humanagi_tenant_rw;

-- The same count for the current tenant (api's per-tenant cap).
CREATE FUNCTION app.job_queue_depth_tenant(p_queue text) RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
  SELECT count(*)::integer FROM app.job_slots s
  WHERE s.queue = p_queue AND s.state IN ('queued', 'active') AND s.tenant_id = app.current_tenant()
$$;
REVOKE ALL ON FUNCTION app.job_queue_depth_tenant(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.job_queue_depth_tenant(text) TO humanagi_tenant_rw;

-- Closes, for each tenant in turn, pending plans whose job ended without a result (TP §8):
-- dead at the run limit → timeout; dead expired, or queued past its deadline → busy; dead
-- otherwise → internal_error; active with its claim more than 20 s old (lease_until earlier than
-- now + 280 s) → worker_lost; job gone → job_missing. Publishes site.route_plan.finished for each
-- plan it closes, deletes plans finished more than 7 days ago, and returns counts.
CREATE FUNCTION app.route_plan_sweep() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_saved text[] := ARRAY[
    pg_catalog.current_setting('app.tenant_id', true), pg_catalog.current_setting('app.request_id', true),
    pg_catalog.current_setting('app.actor_kind', true), pg_catalog.current_setting('app.actor_id', true),
    pg_catalog.current_setting('app.on_behalf_of', true), pg_catalog.current_setting('app.person_id', true)];
  t record;
  p record;
  f record;
  v_reason text;
  v_closed jsonb := '{}';
  v_deleted integer := 0;
  v_count integer;
BEGIN
  IF NOT pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended('humanagi.routes.plans-sweep', 0)) THEN
    RETURN '{"skipped": true}'::jsonb;
  END IF;
  PERFORM pg_catalog.set_config('app.request_id', 'route-plan-sweep', true);
  PERFORM pg_catalog.set_config('app.actor_kind', 'system', true);
  PERFORM pg_catalog.set_config('app.actor_id', '', true);
  PERFORM pg_catalog.set_config('app.on_behalf_of', '', true);
  PERFORM pg_catalog.set_config('app.person_id', '', true);
  FOR t IN SELECT x.id FROM app.tenants x ORDER BY x.id
  LOOP
    PERFORM pg_catalog.set_config('app.tenant_id', t.id::text, true);
    FOR p IN
      SELECT r.id, r.site_id, r.job_id FROM app.route_plans r
      WHERE r.state = 'pending' ORDER BY r.requested_at, r.id
    LOOP
      v_reason := NULL;
      SELECT * INTO f FROM app.job_facts(p.job_id);
      IF NOT FOUND THEN
        v_reason := 'job_missing';
      ELSIF f.out_state = 'dead' AND f.out_failure_kind = 'run_limit' THEN
        v_reason := 'timeout';
      ELSIF f.out_state = 'dead' AND f.out_dead_reason = 'expired' THEN
        v_reason := 'busy';
      ELSIF f.out_state = 'queued' AND f.out_expires_at < pg_catalog.now() THEN
        v_reason := 'busy';
      ELSIF f.out_state = 'dead' THEN
        v_reason := 'internal_error';
      ELSIF f.out_state = 'active' AND f.out_lease_until < pg_catalog.now() + interval '280 seconds' THEN
        v_reason := 'worker_lost';
      END IF;
      CONTINUE WHEN v_reason IS NULL;
      UPDATE app.route_plans
      SET state = 'failed', reason = v_reason, finished_at = pg_catalog.now()
      WHERE id = p.id AND state = 'pending';
      CONTINUE WHEN NOT FOUND;
      v_closed := pg_catalog.jsonb_set(v_closed, ARRAY[v_reason],
        pg_catalog.to_jsonb(coalesce((v_closed ->> v_reason)::integer, 0) + 1));
      PERFORM pg_catalog.pg_notify('hf_live_site', pg_catalog.jsonb_build_object(
        'v', 1, 'type', 'site.route_plan.finished', 'tenantId', t.id, 'siteId', p.site_id,
        'planId', p.id,
        'at', pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text);
    END LOOP;
    DELETE FROM app.route_plans
    WHERE state <> 'pending' AND finished_at < pg_catalog.now() - interval '7 days';
    GET DIAGNOSTICS v_count = ROW_COUNT;
    v_deleted := v_deleted + v_count;
  END LOOP;
  PERFORM pg_catalog.set_config('app.tenant_id', coalesce(v_saved[1], ''), true);
  PERFORM pg_catalog.set_config('app.request_id', coalesce(v_saved[2], ''), true);
  PERFORM pg_catalog.set_config('app.actor_kind', coalesce(v_saved[3], ''), true);
  PERFORM pg_catalog.set_config('app.actor_id', coalesce(v_saved[4], ''), true);
  PERFORM pg_catalog.set_config('app.on_behalf_of', coalesce(v_saved[5], ''), true);
  PERFORM pg_catalog.set_config('app.person_id', coalesce(v_saved[6], ''), true);
  RETURN pg_catalog.jsonb_build_object('closed', v_closed, 'deleted', v_deleted);
END
$$;
REVOKE ALL ON FUNCTION app.route_plan_sweep() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.route_plan_sweep() TO humanagi_worker;

RESET ROLE;

-- migrate:down
-- Forward-only (ADR-0025): dbmate requires this marker; the section stays empty.
