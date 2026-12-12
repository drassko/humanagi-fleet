# ADR-0021: Customer data is delivered by push export and by a read-only Data API

- **Status:** Accepted
- **Date:** 2026-11-25
- **Decision log:** D-21
- **Phase:** 1
- **Deciders:** Dragan Stankovski

## Context

Customers want their robots' raw and analysed data in their own cloud platforms: data lakes, BI tools, maintenance systems. Some prefer files landing in their storage, which their platform reads later. Others want their platform to pull data for their own robots on demand. Both must respect tenant isolation, scoping and revocation (ADR-0022), and be part of phase 1.

## Decision

Offer both; customers can use either or both.

**Push — export profiles** (a new `exporter` container, Python):

- **Destinations:** Amazon S3 and S3-compatible stores, Azure Blob Storage and ADLS Gen2, Google Cloud Storage.
- **Data:** Parquet tables (missions, measurements, alarms, positions), original raw files and JSON manifests, in a Hive-style partitioned layout (`site=…/<table>/date=…/`). Spark, Databricks, Athena, Synapse and BigQuery can read it directly.
- **Triggers:** run analysed (default), run uploaded, hourly, or a manual backfill.
- **Delivery:** at-least-once, with stable object names, so a re-delivery overwrites instead of duplicating. Data files first, manifest last; the manifest lists every file with its size and SHA-256.
- **Failures:** retries with backoff for up to 24 h, then admin alerts; a per-run delivery log with re-send.
- **Credentials:** federated access preferred (AWS IAM role via STS with external ID, Azure managed identity or service principal, Google workload identity federation). Stored secrets are encrypted and never shown again. "Test connection" runs before saving.
- **Schema:** version in the path (`v1`), additive changes only within a version, with a JSON Schema and data dictionary per table.

**Pull — Data API** (`/data/v1`, inside `api` with its own auth plugin and rate limiter):

- Read-only REST, described in OpenAPI 3.1.
- Incremental sync with `updated_since`, stable cursors and tombstones for deletions.
- Pages up to 1,000 items; asynchronous bulk exports in Parquet or CSV.
- Signed file links; per-credential rate limits with `429` and `Retry-After`.
- **Webhooks:** `run.completed`, `run.analysed`, `alarm.raised`, `alarm.resolved`, `export.delivered`, signed with HMAC-SHA256 over timestamp and body, with event IDs for deduplication.

The `exporter` is the only container with outbound internet access. *(Amended by ADR-0028: `exporter` and `keycloak` have outbound access, each limited to configured targets.)*

## Options considered

### Option A — Push and pull (chosen)

- Pros: fits both data-lake customers and application integrations; open formats avoid lock-in.
- Cons: two delivery paths to build and support.

### Option B — Pull API only

- Pros: one path; customers control timing.
- Cons: every customer must build and run a sync job; poor fit for data lakes.
- Rejected.

### Option C — Push only

- Pros: simple for data lakes.
- Cons: no selective or on-demand queries for applications.
- Rejected.

### Option D — Direct read access to our database or object store

- Pros: no export code.
- Cons: breaks tenant isolation and schema stability; exposes internal storage.
- Rejected.

## Consequences

**Positive**

- Customers own a complete, self-describing copy of their data in their own cloud.

**Negative / costs we accept**

- A new outbound network path (only the exporter, HTTPS 443).
- Exported data leaves our retention control; the privacy options (face blurring, PPE images excluded by default) apply before export.
- Risk R16 (customer storage unavailable or misconfigured), mitigated by tests, retries and alerts.

**Follow-up work**

- Confirm NFR-18 (≤ 15 min delivery after analysis) and NFR-20 (Data API p95 < 500 ms).
- Sandbox tenant with sample data; examples in Python and TypeScript.

## Revisit when

- Customers ask for open table formats (Apache Iceberg tables, planned for phase 3).
- Data API load justifies its own container.

## References

- Architecture Design Document: Customer data integration (Push, Pull); APIs and contracts; NFR-18, NFR-20; Risk R16; UC-29, UC-30
- Related: ADR-0008, ADR-0010, ADR-0022
