-- The signed-in person's name and email for GET /v1/me (F-04, Technical Plan
-- §9). Found through the session's ID hash, as settings are: the API never
-- passes a person ID in (ADR-0037 T2). Added in the F-04 build: the identity
-- migration had no way for the API to read a person's name.
-- migrate:up
SET LOCAL ROLE humanagi_owner;

CREATE FUNCTION app.session_person(p_id_hash bytea)
RETURNS TABLE (out_id uuid, out_name text, out_email text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
  SELECT p.id, p.display_name, p.email
  FROM app.console_sessions s JOIN app.persons p ON p.id = s.person_id
  WHERE s.id_hash = p_id_hash;
$$;
REVOKE EXECUTE ON FUNCTION app.session_person(bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.session_person(bytea) TO humanagi_api;

RESET ROLE;

-- migrate:down
-- Forward-only (ADR-0025): dbmate requires this marker; the section stays empty.
