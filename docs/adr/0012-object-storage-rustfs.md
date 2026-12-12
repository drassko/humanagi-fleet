# ADR-0012: Object storage through the S3 API; bundled store is RustFS 1.0, version-pinned and validated in the pilot; not MinIO

- **Status:** Accepted (conditional on the pilot test suite)
- **Date:** 2026-11-25
- **Decision log:** D-12
- **Phase:** 1
- **Deciders:** Dragan Stankovski

## Context

Raw captures, processed outputs, point clouds, map tiles, reports and backups need object storage. Our cloud and self-hosted installs need a bundled store that runs as one container on a Compose host. Customers may also bring their own S3.

MinIO's community edition moved away from open-source distribution, so it is no longer a safe default to bundle. The earlier shortlist was Garage and SeaweedFS. RustFS reached its 1.0 general-availability release on 16 September 2026: Apache 2.0, S3-compatible, written in Rust, with a production-ready core storage engine.

## Decision

- All platform code talks to object storage only through the S3 API.
- The bundled store is RustFS 1.0, in single-node mode. It covers multipart upload, versioning, lifecycle rules and erasure coding.
- Installs pin a 1.0.x release. Preview features (MinIO on-disk compatibility, S3 Tables) are never enabled.
- `humanagi install` generates unique credentials, replacing the default admin keys, and prepares the data volume for the container's fixed user (UID 10001).
- A pilot test suite must pass before the first customer install, and again for every RustFS update: multipart upload, per-part checksums, versioning, lifecycle, backup, restore and upgrade.
- Customers may use their own S3 instead. SeaweedFS is the fallback bundled store.

## Options considered

### Option A — RustFS 1.0 (chosen)

- Pros: Apache 2.0; single container; the features we need; performance-oriented implementation.
- Cons: a young project — GA only in September 2026; smaller operational track record.

### Option B — SeaweedFS

- Pros: mature; Apache 2.0; scales well.
- Cons: more components (master, volume, filer) to run and tune for a one-host install.
- Kept as the fallback.

### Option C — Garage

- Pros: simple, designed for small multi-site clusters.
- Cons: AGPL licence to review for distribution; no lifecycle and versioning parity we rely on (to verify).
- Not chosen.

### Option D — MinIO

- Pros: the most widely used S3-compatible store.
- Cons: community edition no longer distributed as open source; licence and supply risk.
- Rejected.

## Consequences

**Positive**

- The bundled store can be swapped (customer S3, SeaweedFS) without code changes.

**Negative / costs we accept**

- Residual risk R3 stays Medium: we depend on a young project and must watch its security advisories.
- The pilot suite is a release gate for every RustFS update.

**Follow-up work**

- Write and automate the pilot test suite.
- Document the SeaweedFS fallback install path.

## Revisit when

- The pilot suite fails, a serious security issue is not fixed promptly, or the licence changes (switch to SeaweedFS).

## References

- Architecture Design Document: Deployment (Object storage: RustFS); Risk R3; Open questions
- RustFS 1.0 GA: https://aicybr.com/blog/rustfs-1-0-ga-s3-object-storage, https://byteiota.com/rustfs-1-0-ga-minio-alternative/
- MinIO community edition status: https://itsfoss.com/news/minio-moves-away-from-open-source/
- Related: ADR-0001, ADR-0005
