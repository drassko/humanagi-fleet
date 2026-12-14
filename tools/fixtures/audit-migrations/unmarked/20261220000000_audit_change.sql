-- Synthetic fixture: a later migration that changes an audit function without the marker.
-- migrate:up
CREATE OR REPLACE FUNCTION app.audit_append() RETURNS void LANGUAGE sql AS $$ SELECT $$;
