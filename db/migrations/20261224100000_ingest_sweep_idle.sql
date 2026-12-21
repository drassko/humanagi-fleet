-- ingest's sweeper also resets idle uploads with no chunk recorded (F-12 drift
-- report 2026-12-21; design docs/designs/F-12-upload-integrity.md §6).
-- 20261223100100_uploads.sql reset only uploads with next_index > 0, so staging
-- objects left by a reset whose cleanup failed, or a staged chunk 0 that was
-- never recorded, stayed for ever when the robot did not return. Every upload
-- in receiving idle for p_idle is now reset and returned, so ingest deletes its
-- staging prefix. The reset also moves last_chunk_at to now(), so an upload the
-- robot never resumes is visited again only after another idle period. As
-- before, the stream token changes: a stream still open on it is superseded.
-- migrate:up

SET LOCAL ROLE humanagi_owner;

CREATE OR REPLACE FUNCTION app.ingest_sweep_stale(p_idle interval)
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
        SET next_index = 0, bytes_received = 0, stream_id = gen_random_uuid(),
            last_chunk_at = now()
        WHERE f.tenant_id = t.id AND f.state = 'receiving'
          AND f.last_chunk_at < now() - p_idle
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

RESET ROLE;

-- migrate:down
-- Forward-only (ADR-0025): dbmate requires this marker; the section stays empty.
