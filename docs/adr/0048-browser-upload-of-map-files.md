# ADR-0048: Browser upload of map files by a signed PUT

- **Status:** Accepted
- **Date:** 2026-12-22
- **Decision log:** — (refines D-12; no decision of its own)
- **Phase:** 1
- **Deciders:** Dragan Stankovski
- **Amends:** the F-12 design, §9 ([`docs/designs/F-12-upload-integrity.md`](../designs/F-12-upload-integrity.md))
- **References:** [ADR-0030](0030-tls-on-internal-hops.md)

## Context

F-12 made `/files/` download-only: Nginx allows GET and HEAD, request bodies are limited to 1 MiB, and `api` signs downloads but never connects to object storage (rule 10: browsers only get short-lived signed links). F-13 imports point clouds of up to 64 MiB from the browser, and graph files of up to 4 MiB. `ingest`'s sweeper deletes anything under `staging/` without an upload row of its own.

## Decision

- **The point cloud** goes by a SigV4 presigned `PUT`, signed by `api` for one key, one size (`Content-Length`) and 15 minutes, to `t/{tenant}/sites/{site}/maps/{map}/incoming/{import}.pcd`, outside `staging/`. A new Nginx location accepts `PUT` only on that key pattern, with `client_max_body_size ${MAP_MAX_PCD_BYTES}` (default 64 MiB), forwarding to object storage like the download location (TLS 1.3, certificate verification, the signed Host).
- **Verification.** The worker copies the incoming object server-side to the immutable, content-addressed key `…/bases/{sha256}.pcd` and reads it back in full; it counts only when the SHA-256 matches the one the browser computed. A late or replayed upload can only touch the incoming key, which nothing reads after the import ends.
- **The graph file** travels base64-encoded in `POST /v1/sites/{siteId}/map-imports`: the decoded file at most 4 MiB (checked by the handler), a 6 MiB body limit on that route in Fastify and in a dedicated Nginx location. The worker writes the exact bytes to `…/graphs/{import}.json`.
- `api` still only signs; `POST` and `DELETE` stay refused everywhere under `/files/`.

## Options considered

### Option A — Signed PUT through a narrow Nginx location (chosen)

- Pros: `api` stays sign-only; large files don't pass through the API process.
- Cons: one more Nginx location that accepts writes.

### Option B — Stream through `api`

- Pros: no new Nginx location.
- Cons: `api` gains write access to object storage (against F-12 and F-29's key scopes); large bodies pass through the process serving REST and live updates.
- Why rejected: `api` stays sign-only.

## Consequences

**Positive**

- Rule 9's read-back applies to map uploads; a verified base can't be overwritten.

**Negative / costs we accept**

- Nginx accepts `PUT` on one pattern; `check-isolation.sh` probes a `PUT` elsewhere (refused by Nginx) and an unsigned `PUT` (refused by object storage).
- RustFS's signed checksum header isn't used until F-30 tests it.

## Revisit when

- F-30 confirms RustFS honours signed checksums or conditional writes.

## References

- F-13 design, Technical Plan §2, §6
