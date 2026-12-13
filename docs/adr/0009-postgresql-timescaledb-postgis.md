# ADR-0009: PostgreSQL 17 with TimescaleDB and PostGIS; row-level security

- **Status:** Accepted
- **Date:** 2026-11-25
- **Decision log:** D-09
- **Phase:** 1
- **Deciders:** Dragan Stankovski
- **Refined by:** ADR-0037 (database roles and tenant context)

## Context

The platform stores three kinds of data that are often split across separate products:

- relational records (tenants, robots, missions, alarms);
- time series (measurements, telemetry, positions);
- geometry (map annotations, zones, route graphs, POI poses).

Installs are one host each (ADR-0002) and must be simple to back up and restore. Multi-tenancy must be enforced in the database, not only in code (ADR-0014).

## Decision

- PostgreSQL 17 as the single database for every install.
- TimescaleDB (Community) for measurements and telemetry as hypertables: 1-day chunks, compression after 7 days, retention from the tenant's licence tier (default 12 months), continuous aggregates for hourly and daily roll-ups.
- PostGIS for map geometry in the map frame, including map editor validation (ADR-0023).
- Row-level security on every tenant-owned table.
- The same database also hosts the job queue (ADR-0010) and internal live events (ADR-0011).

## Options considered

### Option A — PostgreSQL + TimescaleDB + PostGIS (chosen)

- Pros: one engine to operate, back up and restore; SQL joins across records, time series and geometry; mature RLS.
- Cons: TimescaleDB licence terms are a dependency (risk R14).

### Option B — PostgreSQL plus a separate time-series database (InfluxDB, ClickHouse)

- Pros: specialised storage and query speed for very large series.
- Cons: a second database to back up, secure and keep consistent; no joins with records and geometry.
- Rejected for phase 1.

### Option C — Document database (MongoDB)

- Pros: flexible schemas.
- Cons: weaker relational integrity, no row-level security equivalent, weaker geospatial and time-series support for our queries.
- Rejected.

## Consequences

**Positive**

- One backup (pgBackRest) covers all structured data, jobs and events.
- Trends, reports and the Data API query one place.

**Negative / costs we accept**

- PostgreSQL is a critical single component per install; capacity planning matters as fleets grow.

**Follow-up work**

- Retention and compression policies driven by licence tier.
- Fallback plan if TimescaleDB terms change: native PostgreSQL partitioning.

## Revisit when

- Time-series volume outgrows one PostgreSQL host even with compression.
- TimescaleDB licence terms change for our use.

## References

- Architecture Design Document: Data model and storage layout; Technology stack; Risk R14
- Timescale License: https://www.tigerdata.com/legal/licenses
- Related: ADR-0010, ADR-0011, ADR-0014
