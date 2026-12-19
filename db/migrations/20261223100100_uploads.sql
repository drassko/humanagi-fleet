-- Uploads (F-12, build phase P2; design docs/designs/F-12-upload-integrity.md
-- §2–§6, §8; ADR-0037 note from F-12). Eight tenant tables under forced
-- row-level security, written only by ingest (humanagi_ingest_rw) through
-- @humanagi/db's entry points and read by api (humanagi_tenant_rw):
--   mission_runs     runs created by a robot's first manifest (stub until F-18)
--   run_manifests    accepted manifests that added entries or set final
--   captures         one row per file entry; listed → verified | lost
--   run_skips        one row per skipped entry
--   upload_files     one row per file (manifest or capture) on Ingest.Upload
--   upload_chunks    chunks of files still uploading
--   upload_refusals  refused chunks, files and manifests, for the robot page
--   analysis_ready   one row per verified capture, relayed into jobs by F-20 (ADR-0046)
-- Also: ingest_rw reads robots and sensor kits (policies altered), immutability
-- and retirement triggers, and three definer functions for ingest's sweeper.
-- migrate:up

SET LOCAL ROLE humanagi_owner;

CREATE TABLE app.mission_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  site_id uuid NOT NULL,
  robot_id uuid NOT NULL,
  robot_run_id uuid NOT NULL,
  origin text NOT NULL DEFAULT 'robot' CHECK (origin = 'robot'),
  kind text NOT NULL DEFAULT 'inspection' CHECK (kind = 'inspection'),
  assignment_id uuid NOT NULL,
  kit_changed boolean NOT NULL DEFAULT false,
  data_status text NOT NULL DEFAULT 'awaiting_files'
    CHECK (data_status IN ('awaiting_files', 'all_accounted_for', 'abandoned')),
  final_manifest_sha256 bytea CHECK (final_manifest_sha256 IS NULL OR octet_length(final_manifest_sha256) = 32),
  next_seq integer NOT NULL DEFAULT 1 CHECK (next_seq >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, robot_id, robot_run_id),
  FOREIGN KEY (tenant_id, site_id) REFERENCES app.sites (tenant_id, id),
  FOREIGN KEY (tenant_id, robot_id) REFERENCES app.robots (tenant_id, id),
  FOREIGN KEY (tenant_id, assignment_id) REFERENCES app.sensor_platform_assignments (tenant_id, id),
  CONSTRAINT mission_runs_ended CHECK ((ended_at IS NULL) = (data_status = 'awaiting_files')),
  CONSTRAINT mission_runs_final CHECK (data_status <> 'all_accounted_for' OR final_manifest_sha256 IS NOT NULL)
);
CREATE INDEX mission_runs_robot_status ON app.mission_runs (tenant_id, robot_id, data_status);
CREATE INDEX mission_runs_site ON app.mission_runs (tenant_id, site_id, robot_id);

CREATE TABLE app.run_manifests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  run_id uuid NOT NULL,
  seq integer NOT NULL CHECK (seq >= 1),
  file_id text NOT NULL CHECK (file_id ~ '^manifest\.[A-Za-z0-9._-]{1,55}$'),
  sha256 bytea NOT NULL CHECK (octet_length(sha256) = 32),
  size integer NOT NULL CHECK (size BETWEEN 1 AND 4194304),
  object_key text NOT NULL CHECK (length(object_key) BETWEEN 1 AND 512),
  entry_count integer NOT NULL CHECK (entry_count >= 1),
  final boolean NOT NULL,
  accepted_at timestamptz NOT NULL DEFAULT now(),
  correlation_id text NOT NULL CHECK (correlation_id ~ '^[A-Za-z0-9-]{1,64}$'),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, run_id, seq),
  UNIQUE (tenant_id, run_id, file_id),
  FOREIGN KEY (tenant_id, run_id) REFERENCES app.mission_runs (tenant_id, id)
);

CREATE TABLE app.captures (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  run_id uuid NOT NULL,
  robot_id uuid NOT NULL,
  file_id text NOT NULL CHECK (file_id ~ '^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$' AND file_id !~ '^manifest\.'),
  poi_ref text CHECK (poi_ref IS NULL OR length(poi_ref) BETWEEN 1 AND 200),
  task_ref text CHECK (task_ref IS NULL OR length(task_ref) BETWEEN 1 AND 200),
  slot text NOT NULL CHECK (slot ~ '^[a-z][a-z0-9_]{0,63}$'),
  output text NOT NULL CHECK (output ~ '^[a-z][a-z0-9_]{0,63}$'),
  assignment_id uuid NOT NULL,
  descriptor_id text NOT NULL,
  descriptor_version text NOT NULL CHECK (descriptor_version ~ '^[0-9]+\.[0-9]+$'),
  data_kind text NOT NULL,
  content_type text NOT NULL CHECK (content_type IN ('image/jpeg', 'image/png', 'application/octet-stream')),
  captured_at timestamptz NOT NULL,
  pose jsonb CHECK (pose IS NULL OR jsonb_typeof(pose) = 'object'),
  metadata jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(metadata) = 'object'),
  size bigint NOT NULL CHECK (size BETWEEN 1 AND 2147483648),
  sha256 bytea NOT NULL CHECK (octet_length(sha256) = 32),
  state text NOT NULL DEFAULT 'listed' CHECK (state IN ('listed', 'verified', 'lost')),
  lost_reason text CHECK (lost_reason IS NULL OR length(lost_reason) BETWEEN 1 AND 500),
  listed_at timestamptz NOT NULL DEFAULT now(),
  verified_at timestamptz,
  object_key text NOT NULL CHECK (length(object_key) BETWEEN 1 AND 512),
  manifest_id uuid NOT NULL,
  correlation_id text NOT NULL CHECK (correlation_id ~ '^[A-Za-z0-9-]{1,64}$'),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, run_id, file_id),
  FOREIGN KEY (tenant_id, run_id) REFERENCES app.mission_runs (tenant_id, id),
  FOREIGN KEY (tenant_id, robot_id) REFERENCES app.robots (tenant_id, id),
  FOREIGN KEY (tenant_id, assignment_id) REFERENCES app.sensor_platform_assignments (tenant_id, id),
  FOREIGN KEY (tenant_id, manifest_id) REFERENCES app.run_manifests (tenant_id, id),
  CONSTRAINT captures_lost CHECK ((state = 'lost') = (lost_reason IS NOT NULL)),
  CONSTRAINT captures_verified CHECK ((state = 'verified') = (verified_at IS NOT NULL))
);
CREATE INDEX captures_robot_state ON app.captures (tenant_id, robot_id, state);
CREATE INDEX captures_robot_latest ON app.captures (tenant_id, robot_id, verified_at DESC)
  WHERE state = 'verified';

CREATE TABLE app.run_skips (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  run_id uuid NOT NULL,
  skip_id text NOT NULL CHECK (skip_id ~ '^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$'),
  poi_ref text CHECK (poi_ref IS NULL OR length(poi_ref) BETWEEN 1 AND 200),
  task_ref text CHECK (task_ref IS NULL OR length(task_ref) BETWEEN 1 AND 200),
  slot text CHECK (slot IS NULL OR slot ~ '^[a-z][a-z0-9_]{0,63}$'),
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 500),
  manifest_id uuid NOT NULL,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, run_id, skip_id),
  FOREIGN KEY (tenant_id, run_id) REFERENCES app.mission_runs (tenant_id, id),
  FOREIGN KEY (tenant_id, manifest_id) REFERENCES app.run_manifests (tenant_id, id)
);

CREATE TABLE app.upload_files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  robot_id uuid NOT NULL,
  robot_run_id uuid NOT NULL,
  file_id text NOT NULL CHECK (file_id ~ '^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$'),
  kind text NOT NULL CHECK (kind IN ('manifest', 'capture')),
  run_id uuid,
  next_index integer NOT NULL DEFAULT 0 CHECK (next_index >= 0),
  bytes_received bigint NOT NULL DEFAULT 0 CHECK (bytes_received >= 0),
  state text NOT NULL DEFAULT 'receiving' CHECK (state IN ('receiving', 'verified')),
  stream_id uuid NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  last_chunk_at timestamptz NOT NULL DEFAULT now(),
  verified_at timestamptz,
  correlation_id text NOT NULL CHECK (correlation_id ~ '^[A-Za-z0-9-]{1,64}$'),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, robot_id, robot_run_id, file_id),
  FOREIGN KEY (tenant_id, robot_id) REFERENCES app.robots (tenant_id, id),
  FOREIGN KEY (tenant_id, run_id) REFERENCES app.mission_runs (tenant_id, id),
  CONSTRAINT upload_files_kind CHECK ((kind = 'manifest') = (file_id ~ '^manifest\.')),
  CONSTRAINT upload_files_capture_run CHECK (kind = 'manifest' OR run_id IS NOT NULL),
  CONSTRAINT upload_files_verified CHECK ((state = 'verified') = (verified_at IS NOT NULL))
);
CREATE INDEX upload_files_receiving ON app.upload_files (tenant_id, state, last_chunk_at)
  WHERE state = 'receiving';

CREATE TABLE app.upload_chunks (
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  upload_file_id uuid NOT NULL,
  index integer NOT NULL CHECK (index >= 0),
  sha256 bytea NOT NULL CHECK (octet_length(sha256) = 32),
  size integer NOT NULL CHECK (size BETWEEN 1 AND 1048576),
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, upload_file_id, index),
  FOREIGN KEY (tenant_id, upload_file_id) REFERENCES app.upload_files (tenant_id, id)
);

CREATE TABLE app.upload_refusals (
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  robot_id uuid NOT NULL,
  -- text, so a run_id that isn't a UUID (UNKNOWN_RUN) can be recorded
  robot_run_id text NOT NULL CHECK (octet_length(robot_run_id) BETWEEN 1 AND 64),
  file_id text NOT NULL CHECK (octet_length(file_id) BETWEEN 1 AND 64),
  reason text NOT NULL CHECK (reason IN (
    'FILE_SHA256_MISMATCH', 'FILE_SHA256_CONFLICT', 'TOO_LARGE', 'UNKNOWN_RUN',
    'MANIFEST_INVALID', 'MANIFEST_CONFLICT', 'NOT_LISTED', 'SENSOR_NOT_ATTACHED')),
  run_id uuid,
  count integer NOT NULL DEFAULT 1 CHECK (count >= 1),
  first_at timestamptz NOT NULL DEFAULT now(),
  last_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, robot_id, robot_run_id, file_id, reason),
  FOREIGN KEY (tenant_id, robot_id) REFERENCES app.robots (tenant_id, id),
  FOREIGN KEY (tenant_id, run_id) REFERENCES app.mission_runs (tenant_id, id)
);
CREATE INDEX upload_refusals_robot ON app.upload_refusals (tenant_id, robot_id, last_at);

CREATE TABLE app.analysis_ready (
  tenant_id uuid NOT NULL REFERENCES app.tenants (id),
  capture_id uuid NOT NULL,
  run_id uuid NOT NULL,
  correlation_id text NOT NULL CHECK (correlation_id ~ '^[A-Za-z0-9-]{1,64}$'),
  ready_at timestamptz NOT NULL DEFAULT now(),
  relayed_at timestamptz,
  PRIMARY KEY (tenant_id, capture_id),
  FOREIGN KEY (tenant_id, capture_id) REFERENCES app.captures (tenant_id, id),
  FOREIGN KEY (tenant_id, run_id) REFERENCES app.mission_runs (tenant_id, id)
);
-- F-20's relay reads the rows not yet relayed, oldest first.
CREATE INDEX analysis_ready_pending ON app.analysis_ready (tenant_id, ready_at)
  WHERE relayed_at IS NULL;

-- Immutability (§5): manifests never change; a capture changes only while
-- listed; a ready row may only be marked relayed, once.
CREATE FUNCTION app.uploads_immutable() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, app, pg_temp
AS $$
BEGIN
  IF TG_TABLE_NAME = 'run_manifests' THEN
    RAISE EXCEPTION 'a run manifest never changes' USING ERRCODE = 'P0001', HINT = 'humanagi:immutable';
  ELSIF TG_TABLE_NAME = 'captures' THEN
    IF OLD.state <> 'listed' THEN
      RAISE EXCEPTION 'a verified or lost capture never changes' USING ERRCODE = 'P0001', HINT = 'humanagi:immutable';
    END IF;
    IF TG_OP = 'DELETE' THEN
      RAISE EXCEPTION 'a capture is never deleted' USING ERRCODE = 'P0001', HINT = 'humanagi:immutable';
    END IF;
    RETURN NEW;
  ELSIF TG_TABLE_NAME = 'analysis_ready' THEN
    IF TG_OP = 'DELETE' OR OLD.relayed_at IS NOT NULL OR NEW.relayed_at IS NULL
       OR NEW.tenant_id <> OLD.tenant_id OR NEW.capture_id <> OLD.capture_id
       OR NEW.run_id <> OLD.run_id OR NEW.correlation_id <> OLD.correlation_id
       OR NEW.ready_at <> OLD.ready_at THEN
      RAISE EXCEPTION 'a ready row may only be marked relayed, once' USING ERRCODE = 'P0001', HINT = 'humanagi:immutable';
    END IF;
    RETURN NEW;
  END IF;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION app.uploads_immutable() FROM PUBLIC;
CREATE TRIGGER run_manifests_immutable BEFORE UPDATE OR DELETE ON app.run_manifests
  FOR EACH ROW EXECUTE FUNCTION app.uploads_immutable();
CREATE TRIGGER captures_immutable BEFORE UPDATE OR DELETE ON app.captures
  FOR EACH ROW EXECUTE FUNCTION app.uploads_immutable();
CREATE TRIGGER analysis_ready_immutable BEFORE UPDATE OR DELETE ON app.analysis_ready
  FOR EACH ROW EXECUTE FUNCTION app.uploads_immutable();

-- Row-level security: forced, so it binds the owner and the definer functions too.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['mission_runs', 'run_manifests', 'captures', 'run_skips',
                           'upload_files', 'upload_chunks', 'upload_refusals', 'analysis_ready'] LOOP
    EXECUTE format('ALTER TABLE app.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE app.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON app.%I FOR ALL '
      'TO humanagi_ingest_rw, humanagi_tenant_rw, humanagi_owner '
      'USING (tenant_id = (SELECT app.current_tenant())) '
      'WITH CHECK (tenant_id = (SELECT app.current_tenant()))', t);
  END LOOP;
END
$$;

-- ingest writes the upload tables; api reads them (the catalog-driven tenancy
-- tests read every tenant table, so api's role reads all eight).
GRANT SELECT, INSERT, UPDATE ON app.mission_runs, app.run_manifests, app.captures, app.run_skips,
  app.upload_files, app.upload_chunks, app.upload_refusals, app.analysis_ready TO humanagi_ingest_rw;
GRANT DELETE ON app.upload_chunks, app.upload_refusals TO humanagi_ingest_rw;
GRANT SELECT ON app.mission_runs, app.run_manifests, app.captures, app.run_skips,
  app.upload_files, app.upload_chunks, app.upload_refusals, app.analysis_ready TO humanagi_tenant_rw;

-- ingest resolves a run's sensor kit (§3): it reads robots, attachments,
-- assignments and descriptors, and nothing else outside its tables.
ALTER POLICY tenant_isolation ON app.robots TO humanagi_tenant_rw, humanagi_owner, humanagi_ingest_rw;
ALTER POLICY tenant_isolation ON app.sensor_attachments TO humanagi_tenant_rw, humanagi_owner, humanagi_ingest_rw;
ALTER POLICY tenant_isolation ON app.sensor_platform_assignments TO humanagi_tenant_rw, humanagi_owner, humanagi_ingest_rw;
GRANT SELECT ON app.robots, app.sensor_attachments, app.sensor_platform_assignments,
  app.sensor_descriptors TO humanagi_ingest_rw;

-- Retiring a robot abandons its open runs (§5), as F-11's trigger ends its
-- kit's attachment. The UPDATE locks each run; its refusals go with it.
CREATE FUNCTION app.mission_runs_abandon_on_retire() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
BEGIN
  WITH ended AS (
    UPDATE app.mission_runs
    SET data_status = 'abandoned', ended_at = now()
    WHERE tenant_id = NEW.tenant_id AND robot_id = NEW.id AND data_status = 'awaiting_files'
    RETURNING id
  )
  DELETE FROM app.upload_refusals r
  USING ended e
  WHERE r.tenant_id = NEW.tenant_id AND r.run_id = e.id;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION app.mission_runs_abandon_on_retire() FROM PUBLIC;
CREATE TRIGGER mission_runs_abandon_on_robot_retire AFTER UPDATE OF retired_at ON app.robots
  FOR EACH ROW WHEN (OLD.retired_at IS NULL AND NEW.retired_at IS NOT NULL)
  EXECUTE FUNCTION app.mission_runs_abandon_on_retire();

-- ingest's sweeper (§6): three definer functions, each visiting every tenant
-- as app.robot_link_reset_presence() does (recorded relaxations, ADR-0037 note).

-- Resets uploads idle for p_idle (their chunks go; the robot re-sends from 0)
-- and removes refusals older than 30 days. Returns the reset uploads, so ingest
-- deletes their staging objects.
CREATE FUNCTION app.ingest_sweep_stale(p_idle interval)
RETURNS TABLE (out_tenant_id uuid, out_upload_id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_saved text := pg_catalog.current_setting('app.tenant_id', true);
  t record;
BEGIN
  IF p_idle IS NULL OR p_idle < interval '1 second' THEN
    RAISE EXCEPTION 'idle time must be at least a second' USING ERRCODE = '22023';
  END IF;
  FOR t IN SELECT x.id FROM app.tenants x ORDER BY x.id
  LOOP
    PERFORM pg_catalog.set_config('app.tenant_id', t.id::text, true);
    RETURN QUERY
      WITH reset AS (
        UPDATE app.upload_files f
        SET next_index = 0, bytes_received = 0, stream_id = gen_random_uuid()
        WHERE f.tenant_id = t.id AND f.state = 'receiving'
          AND f.last_chunk_at < now() - p_idle AND f.next_index > 0
        RETURNING f.tenant_id, f.id
      ), gone AS (
        DELETE FROM app.upload_chunks c USING reset r
        WHERE c.tenant_id = r.tenant_id AND c.upload_file_id = r.id
      )
      SELECT r.tenant_id, r.id FROM reset r;
    DELETE FROM app.upload_refusals r
      WHERE r.tenant_id = t.id AND r.last_at < now() - interval '30 days';
  END LOOP;
  PERFORM pg_catalog.set_config('app.tenant_id', coalesce(v_saved, ''), true);
END
$$;
REVOKE EXECUTE ON FUNCTION app.ingest_sweep_stale(interval) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.ingest_sweep_stale(interval) TO humanagi_ingest;

-- Every tenant with its uploads in progress (a null upload for a tenant with
-- none), so ingest knows which staging prefixes are still in use.
CREATE FUNCTION app.ingest_receiving_uploads()
RETURNS TABLE (out_tenant_id uuid, out_upload_id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_saved text := pg_catalog.current_setting('app.tenant_id', true);
  t record;
BEGIN
  FOR t IN SELECT x.id FROM app.tenants x ORDER BY x.id
  LOOP
    PERFORM pg_catalog.set_config('app.tenant_id', t.id::text, true);
    RETURN QUERY
      SELECT t.id, f.id FROM app.upload_files f
      WHERE f.tenant_id = t.id AND f.state = 'receiving'
      UNION ALL
      SELECT t.id, NULL::uuid
      WHERE NOT EXISTS (
        SELECT 1 FROM app.upload_files f WHERE f.tenant_id = t.id AND f.state = 'receiving');
  END LOOP;
  PERFORM pg_catalog.set_config('app.tenant_id', coalesce(v_saved, ''), true);
END
$$;
REVOKE EXECUTE ON FUNCTION app.ingest_receiving_uploads() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.ingest_receiving_uploads() TO humanagi_ingest;

-- The object keys of captures still listed in runs abandoned since p_since:
-- their files will never be verified, so ingest deletes any leftover object.
CREATE FUNCTION app.ingest_abandoned_captures(p_since timestamptz)
RETURNS TABLE (out_tenant_id uuid, out_object_key text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  v_saved text := pg_catalog.current_setting('app.tenant_id', true);
  t record;
BEGIN
  FOR t IN SELECT x.id FROM app.tenants x ORDER BY x.id
  LOOP
    PERFORM pg_catalog.set_config('app.tenant_id', t.id::text, true);
    RETURN QUERY
      SELECT c.tenant_id, c.object_key FROM app.captures c
      JOIN app.mission_runs m ON m.tenant_id = c.tenant_id AND m.id = c.run_id
      WHERE c.tenant_id = t.id AND c.state = 'listed'
        AND m.data_status = 'abandoned' AND m.ended_at >= p_since;
  END LOOP;
  PERFORM pg_catalog.set_config('app.tenant_id', coalesce(v_saved, ''), true);
END
$$;
REVOKE EXECUTE ON FUNCTION app.ingest_abandoned_captures(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.ingest_abandoned_captures(timestamptz) TO humanagi_ingest;

RESET ROLE;

-- migrate:down
-- Forward-only (ADR-0025): dbmate requires this marker; the section stays empty.
