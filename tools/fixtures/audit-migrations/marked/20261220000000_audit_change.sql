-- Synthetic fixture: a later migration that changes an audit table with the marker.
-- migrate:up
ALTER TABLE app.audit_events DROP CONSTRAINT audit_events_stage_check; -- audit-reviewed: F-08 widens the stage list
ALTER TABLE app.audit_events ADD CONSTRAINT audit_events_outcome_correlates -- audit-reviewed: F-08 robot answers are outcomes
  CHECK ((stage IN ('succeeded', 'failed', 'accepted', 'rejected', 'completed', 'expired')) = (correlates_seq IS NOT NULL));
ALTER TABLE app.platform_audit_events DROP CONSTRAINT platform_audit_events_stage_check; -- audit-reviewed: F-08 widens both chains alike
