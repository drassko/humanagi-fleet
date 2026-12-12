# ADR-0007: Console in React and TypeScript, built with Vite, served as static files by Nginx

- **Status:** Accepted
- **Date:** 2026-11-25
- **Decision log:** D-07
- **Phase:** 1
- **Deciders:** Dragan Stankovski

## Context

The console is an operations application behind a login: fleet view, live maps, dashboards, the map editor, alarm handling and reports. It is used on control-room screens and site LANs, needs fast first load (NFR-01: < 3 s on site LAN), and has no public pages that need search-engine indexing. It must run identically in our cloud, on customer servers and air-gapped. The team works in TypeScript, and there is a design system built for it.

## Decision

- A single-page application in React and TypeScript, built with Vite.
- TanStack Router and TanStack Query; the HumanAGI Fleet design system.
- deck.gl for 2D maps and the map editor; three.js with an octree point-cloud loader for 3D (phase 2).
- The build output is static files served by Nginx, which also proxies REST and WebSocket to `api`.
- Development uses the Vite dev server through a Compose override.

## Options considered

### Option A — React SPA with Vite (chosen)

- Pros: static files, no Node server in production; fast builds and hot reload; the largest ecosystem for map and visualisation libraries; easy to air-gap.
- Cons: client-side rendering only, which an internal operations tool does not need anyway.

### Option B — Next.js (server rendering)

- Pros: server rendering and routing built in.
- Cons: a Node.js server in production for no benefit behind a login; more moving parts per install.
- Rejected.

### Option C — Angular or Vue

- Pros: mature frameworks.
- Cons: smaller ecosystem for deck.gl/three.js integrations; the design system is built for React.
- Rejected.

## Consequences

**Positive**

- The console is one static bundle per release, cached by Nginx; nothing to scale.
- The same build serves every deployment mode.

**Negative / costs we accept**

- Code splitting and bundle size need attention to meet NFR-01, especially with map libraries.

**Follow-up work**

- Set a bundle size budget in CI.

## Revisit when

- Public-facing pages (e.g. a customer portal or guest-facing screens) need server rendering.

## References

- Architecture Design Document: Technology stack; System architecture (service inventory); NFR-01
- Related: ADR-0008
