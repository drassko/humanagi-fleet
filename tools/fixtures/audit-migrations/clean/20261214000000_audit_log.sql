-- Synthetic fixture: stands in for the audit-log migration, which is the baseline and never checked.
-- migrate:up
CREATE OR REPLACE FUNCTION app.audit_append() RETURNS void LANGUAGE sql AS $$ SELECT $$;
