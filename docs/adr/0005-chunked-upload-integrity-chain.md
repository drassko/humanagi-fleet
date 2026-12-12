# ADR-0005: Uploads use a gRPC chunked stream with per-chunk SHA-256, ACKs and a run checksum

- **Status:** Accepted
- **Date:** 2026-11-25
- **Decision log:** D-05
- **Phase:** 1
- **Deciders:** Dragan Stankovski

## Context

A patrol produces large files: radiometric thermal frames, ultrasonic audio, acoustic camera frames, high-resolution images and point clouds. Links drop mid-transfer (factory Wi-Fi, roaming, docking). Customers need assurance that no capture is silently lost (NFR-07), and robots have limited disk, so they must know when it is safe to delete.

## Decision

- Each file travels in 1 MB chunks on a gRPC client stream, `Ingest.Upload`, to the `ingest` service, on its own port, separate from the control link.
- Every chunk carries a SHA-256 and is acknowledged individually; a lost link resumes from the last acknowledged chunk.
- Each file has a SHA-256, and the run manifest has a checksum, verified when the run's upload completes.
- Every manifest entry is schema-validated; storage is verified by reading back the object's checksum.
- `ingest` writes metadata and creates analysis jobs in the same database transaction.
- The robot deletes a file only after a "verified" acknowledgement. A failure at any step re-sends the affected chunk or file.
- Small items go first (state, analysed results, manifests), then raw files. The dock is the main upload window.

## Options considered

### Option A — gRPC chunked stream with an integrity chain (chosen)

- Pros: resumable; end-to-end verifiable; same mTLS identity as the robot link; progress per chunk visible in the console.
- Cons: we implement chunking and resumption ourselves.

### Option B — Direct S3 multipart upload from the robot with presigned URLs

- Pros: offloads bytes from our services; very large files handled natively.
- Cons: credentials or presigned links on the robot; integrity and manifest bookkeeping split between two systems; harder to keep "delete only after verified".
- Deferred: an optional path for very large files in phase 3.

### Option C — Upload over the MQTT link

- Pros: one connection.
- Cons: brokers are not built for large binaries; would block control traffic.
- Rejected; uploads never move to MQTT.

## Consequences

**Positive**

- No silent data loss: every capture is accounted for from robot to report.
- The console can show exactly what is still on a robot (`upload_chunks`, `captures` tables).

**Negative / costs we accept**

- All upload bytes pass through `ingest`, which must be sized for peak dock-time throughput.

**Follow-up work**

- Load-test `ingest` with several robots docking at once.

## Revisit when

- Point clouds or video grow beyond what chunked gRPC handles comfortably (enable the phase 3 direct-S3 path).

## References

- Architecture Design Document: Inspection missions, upload and data integrity; APIs and contracts (`Ingest`, `Chunk`); NFR-07
- Related: ADR-0003, ADR-0004, ADR-0012
