# ADR-0001: Docker Compose for every install in phase 1; optional Helm chart later

- **Status:** Accepted
- **Date:** 2026-11-25
- **Decision log:** D-01
- **Phase:** 1–3
- **Deciders:** Dragan Stankovski

## Context

The platform runs in three modes from the same container images: our shared cloud, a dedicated cloud stack per customer, and self-hosted on a customer's own servers. Most industrial customers do not run Kubernetes, and the company has no in-house Kubernetes expertise. Installs are done by field engineers and customer IT, who need a short, repeatable procedure. Phase 1 has about eleven containers and one host per install (ADR-0002).

## Decision

Every phase 1 install is one `docker-compose.yml` plus an `.env` file, running signed images, wrapped by the `humanagi` tool (`install`, `upgrade`, `backup`, `restore`, `status`, `logs`). Compose profiles switch optional parts on (`gpu`, and `monitoring` in phase 2).

An optional Helm chart for Kubernetes follows in phase 2 or 3, built from the same images, for customers who already run a cluster. `.env` settings map one-to-one to Helm values. PostgreSQL and object storage run outside the cluster, so the chart stays stateless. Compose remains the default and the tested path for every release.

## Options considered

### Option A — Docker Compose now, optional Helm chart later (chosen)

- Pros: runs on any Linux server; no specialist skills to operate; the same procedure in our cloud and on site; easy to air-gap with an offline bundle.
- Cons: no automatic rescheduling across nodes; scaling means a bigger host or splitting services by hand.

### Option B — Kubernetes (Helm) from day one

- Pros: self-healing across nodes, rolling upgrades, a familiar target for large IT departments.
- Cons: most customers have no cluster; we would have to operate or support one without in-house expertise; much heavier installs for single-site customers.
- Rejected for phase 1. It returns as an option, not a requirement.

### Option C — Bare-metal or VM install scripts without containers

- Pros: no container runtime.
- Cons: per-OS packaging, drift between installs, harder upgrades and rollbacks.
- Rejected.

## Consequences

**Positive**

- One artefact set (images + Compose file) for every deployment mode.
- Field engineers and customer IT never edit Compose files; the `humanagi` tool owns them.
- Development uses the same images, with a Compose override for hot reload.

**Negative / costs we accept**

- High availability needs a separate mechanism (warm standby, ADR-0002), not the orchestrator.
- The Helm chart is a second packaging path to keep compatible once it exists.

**Follow-up work**

- Build and test the `humanagi` tool, including `restore` on a clean host at every release.
- Keep configuration in `.env` only, so the Helm values mapping stays mechanical.

## Revisit when

- Several customers ask to run the platform on their own Kubernetes (pull the Helm chart forward to phase 2).
- Our shared cloud outgrows what one host plus a standby can serve.

## References

- Architecture Design Document: Phases; Deployment (the `humanagi` tool, Compose profiles, Kubernetes)
- Related: ADR-0002 (hosts and standby), ADR-0012 (object storage outside the cluster)
