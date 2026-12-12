-- Extensions every later migration relies on. Also proves the pinned image
-- contains PostGIS (ADR-0025).
-- migrate:up
CREATE EXTENSION IF NOT EXISTS timescaledb;
CREATE EXTENSION IF NOT EXISTS postgis;

-- migrate:down
-- Forward-only (ADR-0025): dbmate requires this marker; the section stays empty.
