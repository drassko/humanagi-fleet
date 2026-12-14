-- Synthetic fixture: a later migration that changes an audit table with the marker.
-- migrate:up
ALTER TABLE app.audit_events DROP CONSTRAINT audit_events_stage_check; -- audit-reviewed: F-08 widens the stage list
