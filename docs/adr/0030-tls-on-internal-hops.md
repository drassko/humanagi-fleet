# ADR-0030: TLS 1.3 on internal hops, with a per-install internal service CA

- **Status:** Accepted
- **Date:** 2026-12-12
- **Decision log:** D-30 (Architecture Design Document)
- **Phase:** 1
- **Deciders:** Dragan Stankovski
- **Amends:** ADR-0027's key table (adds a fourth per-install key: the internal service CA)

## Context

Rule 13 says "TLS 1.3 everywhere". The design document's security controls table says "TLS 1.3 on HTTPS and gRPC", which could be read as external traffic only. Inside the stack, several hops would otherwise be plaintext even though they stay on internal-only Docker networks: Nginx → Keycloak, Keycloak → PostgreSQL, migrations → PostgreSQL, and later every service → PostgreSQL and → object storage.

During F-00 the human chose to apply TLS to these hops too (decision 7 in ADR-0025).

## Decision

**Every network hop between containers uses TLS 1.3 with certificate verification.** No container offers plain HTTP or plain TCP on a port another container can reach; a listener bound to `127.0.0.1` inside one container is not a hop. **One exception:** Nginx port 80 answers every request with a 301 redirect to HTTPS and nothing else, so browsers typing `http://` reach the console; it never proxies.

| Hop | How |
| --- | --- |
| Browser → `nginx` | TLS 1.3 only (`ssl_protocols TLSv1.3`); port 80 only redirects to HTTPS (exception above), checked by `check-isolation.sh` |
| `nginx` → `keycloak` | HTTPS on 8443; `proxy_ssl_verify on` against the internal CA; `proxy_ssl_protocols TLSv1.3`; Keycloak's plain HTTP port is disabled |
| Any client → `postgres` | `ssl=on`, `ssl_min_protocol_version=TLSv1.3`; `pg_hba.conf` accepts `hostssl` only and rejects `hostnossl`; clients use `sslmode=verify-full` with the internal CA |
| Any client → `objectstore` | HTTPS via `RUSTFS_TLS_PATH`; clients must require TLS 1.3 — **recorded exception, see below** |
| Robots → `robot-link`, `ingest` | mTLS (ADR-0027), unchanged |
| Keycloak management port (9000, health) | Inherits the HTTPS settings (TLS 1.3); it listens on the internal network, so it is never plain HTTP. The container health check is a JDK source-file probe (`deploy/compose/keycloak/HealthCheck.java`) that trusts the internal CA, because the image has no curl |
| Keycloak cluster ports | Not opened: `KC_CACHE=local` (one node per install, D-02) |

**Internal service CA.** Each install gets a fourth per-install key, beside the three in ADR-0027: an **internal service CA** that issues one server certificate per service, with the service's Docker DNS name as subject alternative name. `humanagi install` generates it and the service certificates; `humanagi upgrade` renews certificates before expiry (F-29). The CA private key is needed only to issue certificates. It is not mounted into any running service. Services receive only their own certificate and key, plus the CA certificate.

**Development.** `deploy/compose/scripts/dev-certs.sh` creates a dev-only internal CA in `deploy/compose/dev-ca/`, which is never mounted, and one folder per service in `deploy/compose/certs/<service>/`, holding only that service's certificate and key plus `ca.pem`. Each container mounts only its own folder. Both folders are ignored by Git. The dev CA is never used outside dev and CI.

**Checked on every run** by `deploy/compose/scripts/check-isolation.sh` (locally after `pnpm dev`, and in the `compose-stack` CI job): TLS 1.2 refused and TLS 1.3 answered on Nginx, Keycloak and its management port; no plain HTTP on Keycloak's ports; Keycloak ports 8080 and 7800 closed; PostgreSQL refuses plaintext and TLS 1.2.

**Verified on 2026-12-12 (dev stack):**

- PostgreSQL rejects unencrypted connections ("no encryption") and TLS 1.2 ("protocol version").
- Keycloak and Nginx refuse TLS 1.2 and accept TLS 1.3.
- Keycloak's HTTP port refuses connections.
- dbmate and Keycloak connect to PostgreSQL with `verify-full`.
- Nginx verifies Keycloak's certificate.

## Recorded exception: RustFS also accepts TLS 1.2

RustFS 1.0.7 serves TLS from `RUSTFS_TLS_PATH` but has no setting for a minimum protocol version. A probe with TLS 1.2 succeeded on 2026-12-12. The hop is encrypted and verified, but the server does not refuse TLS 1.2.

**Decision (human, F-00):** accept this as a recorded exception rather than add a TLS-terminating proxy container in front of RustFS.

- The hop stays on the `internal` network, which no outside system can reach.
- Every platform client of object storage (`api`, `ingest`, `worker`, `exporter`, `backup`) must set its own minimum to TLS 1.3, so the platform never negotiates TLS 1.2. This is an acceptance criterion for the backlog items that add those clients.
- `deploy/compose/scripts/check-isolation.sh` reports the exception on every run. If a RustFS update starts refusing TLS 1.2, the script says so and this exception can be removed.
- The F-30 RustFS pilot suite rechecks it for every RustFS update.

Rejected by author: a TLS 1.3 proxy (an Nginx sidecar sharing RustFS's network namespace, with RustFS on `127.0.0.1` in plain HTTP). It would meet rule 13 literally, but it adds a container, a certificate and a health check to every install for a hop no outside system can reach.

## Options considered

### Option A — TLS on every internal hop (chosen by the author)

- Pros: meets rule 13 literally; a compromised container on the internal network cannot read other services' traffic; no exception to explain to auditors.
- Cons: a fourth key and certificate rotation to operate; more configuration per service; some health checks need care.

### Option B — Plaintext on internal-only networks, recorded as an exception

- Pros: simpler; no internal certificates.
- Cons: relies on network isolation alone; contradicts the literal rule 13.
- Rejected by author.

## Consequences

- Every new service in a later backlog item must serve TLS 1.3 on its internal port and verify peers against the internal CA; this is part of its acceptance criteria.
- Certificate expiry becomes an operational concern; `humanagi status` must report it (F-29).
- Restoring an install needs the internal CA, or new service certificates (F-29 restore tests).

## Revisit when

- RustFS gains a minimum-TLS-version setting, or is replaced (ADR-0012 fallback): then remove the exception above.
- An audit or customer contract requires the server side to refuse TLS 1.2: then add the proxy option.
- Phase 2 adds the warm standby or MQTT broker; both need certificates from the same CA.

## Note from F-12 (2026-12-19)

From F-12 ([`docs/designs/F-12-upload-integrity.md`](../designs/F-12-upload-integrity.md), §9, §12), Nginx is an object-storage client: its `/files/` location passes signed GET and HEAD requests to object storage with TLS 1.3 only and the internal CA verified, restricted to `/files/humanagi/t/<tenant>/…`. Browser-originated signed reads therefore reach RustFS through Nginx. `api` is no longer an object-storage client: it signs links with credentials and opens no connection. `ingest` connects with TLS 1.3 minimum. `check-isolation.sh` probes the Nginx hop.

## References

- CLAUDE.md §2 rule 13; Architecture Design Document, Network and security (Table 8)
- ADR-0025 (decision 7), ADR-0027 (per-install keys), ADR-0028 (networks)
