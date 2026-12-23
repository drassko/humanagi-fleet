-- migrate:up transaction:false
-- F-14a (plan P2, Technical Plan §3): a robot's newest position at a site is one
-- index lookup. TimescaleDB builds it one chunk at a time, each in its own short
-- transaction, so robot-link's inserts wait only while the current chunk is
-- indexed. That option cannot run inside a transaction, and a file of several
-- statements runs as one implicit transaction, so this file is this one
-- statement: no SET ROLE (an index belongs to its table's owner; the catalog
-- ownership check skips indexes).
CREATE INDEX telemetry_samples_site_latest ON app.telemetry_samples (tenant_id, robot_id, site_id, time DESC) WITH (timescaledb.transaction_per_chunk);

-- migrate:down
-- Forward-only (ADR-0025): dbmate requires this marker; the section stays empty.
