# ADR-0008: Backend is one Fastify API in TypeScript for the console, workers and integrations

- **Status:** Accepted
- **Date:** 2026-11-25
- **Decision log:** D-08
- **Phase:** 1
- **Deciders:** Dragan Stankovski

## Context

The platform needs a REST API, WebSocket live updates, authentication and tenant scoping, the audit log, the Worker API for external analysis partners, short-lived file links, and (since ADR-0021) the Data API for customer platforms. The team is small. One language for product code reduces context switching between the console and backend.

## Decision

- One `api` container, built with Fastify in TypeScript, holding the domain modules: fleet, missions, maps, sensors, alarms, reports, Meet & Greet, tenants.
- JSON Schema validation on every route; the OpenAPI specification is generated from the Fastify schemas.
- No separate API gateway product: Nginx handles TLS and routing, and the API handles authentication, authorisation (with row-level security, ADR-0014), rate limiting and audit.
- The Data API runs inside `api` under its own route prefix (`/data/v1`), authentication plugin and rate limiter, and can move to its own container when load requires.
- The robot-facing services (`robot-link`, `ingest`) are separate Node.js gRPC servers in TypeScript; analysis runs in Python workers.

## Options considered

### Option A — Fastify modular monolith (chosen)

- Pros: fast, schema-first, generates OpenAPI; one deployable for the team to run; the same language as the console.
- Cons: must keep module boundaries disciplined inside one codebase.

### Option B — NestJS

- Pros: opinionated structure, dependency injection.
- Cons: heavier abstraction for a small team; slower startup and more framework to learn.
- Rejected.

### Option C — Microservices per domain with an API gateway

- Pros: independent scaling and deployment.
- Cons: many more containers per install, distributed transactions, a gateway to operate; wrong trade-off for one-host installs.
- Rejected.

### Option D — Python (FastAPI) for everything

- Pros: one language with the workers.
- Cons: two languages remain anyway (the console is TypeScript); the gRPC services were planned in Node.js.
- Rejected.

## Consequences

**Positive**

- A single, versioned OpenAPI contract for console, workers and integrations.
- Few containers per install.

**Negative / costs we accept**

- A heavy module can slow the whole API; watch for that and split it out (as planned for the Data API) when needed.

**Follow-up work**

- Module boundaries and ownership documented in the repository.

## Revisit when

- One module's load or release cadence differs strongly from the rest.

## References

- Architecture Design Document: System architecture (service inventory); APIs and contracts; Technology stack
- Related: ADR-0007, ADR-0013, ADR-0014, ADR-0021
