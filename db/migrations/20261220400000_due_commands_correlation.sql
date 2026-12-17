-- robot-link's due-commands list gains each command's correlation ID (F-08,
-- drift fix): the expiry sweep writes the `expired` audit row with the
-- command's correlation ID as its request ID, as every other state move does
-- (design §7). A function's result columns cannot change in place, so it is
-- dropped and created again, with the same grants.
-- migrate:up

SET LOCAL ROLE humanagi_owner;

DROP FUNCTION app.robot_link_due_commands();

-- Queued commands across tenants, for robot-link's sweep (a recorded T2
-- relaxation, as robot_link_certificates). Bounded by construction: a command
-- leaves `queued` when the robot answers or 5 s after it expires.
CREATE FUNCTION app.robot_link_due_commands()
RETURNS TABLE (out_tenant_id uuid, out_robot_id uuid, out_id uuid, out_expires_at timestamptz,
  out_correlation_id text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_saved text := pg_catalog.current_setting('app.tenant_id', true);
  t record;
BEGIN
  FOR t IN SELECT x.id FROM app.tenants x WHERE x.status = 'active' ORDER BY x.id
  LOOP
    PERFORM pg_catalog.set_config('app.tenant_id', t.id::text, true);
    RETURN QUERY
      SELECT c.tenant_id, c.robot_id, c.id, c.expires_at, c.correlation_id
      FROM app.commands c
      WHERE c.tenant_id = t.id AND c.state = 'queued'
      ORDER BY c.created_at;
  END LOOP;
  PERFORM pg_catalog.set_config('app.tenant_id', coalesce(v_saved, ''), true);
END
$$;
REVOKE EXECUTE ON FUNCTION app.robot_link_due_commands() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.robot_link_due_commands() TO humanagi_robot_link;

RESET ROLE;

-- migrate:down
-- Forward-only (ADR-0025): dbmate requires this marker; the section stays empty.
