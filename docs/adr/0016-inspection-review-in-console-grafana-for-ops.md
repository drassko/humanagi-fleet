# ADR-0016: Inspection review lives in the console; Grafana only for operations (phase 2) and engineering (phase 3)

- **Status:** Accepted
- **Date:** 2026-11-25
- **Decision log:** D-16
- **Phase:** 1–3
- **Deciders:** Dragan Stankovski

## Context

Analysts review missions POI by POI: captures (thermal frames, audio, acoustic maps, images), values against thresholds, alarms with a lifecycle, and reports. Grafana is excellent for time series, and it was proposed for dashboards. However, inspection review needs domain viewers, alarm actions, roles, tenant scoping and the design system, none of which Grafana provides natively.

## Decision

- **Phase 1:** all inspection review, alarm handling and reports live in the console: mission results POI by POI, asset history across runs, PDF and CSV exports.
- **Phase 2:** Prometheus, Grafana and Loki for platform health and remote diagnosis (UC-26), used by our engineers, not by customers' analysts.
- **Phase 3:** Grafana engineering dashboards for ad-hoc analysis (UC-27).
- Customers' own BI tools get data through CSV export, the Data API and push exports (ADR-0021).

## Options considered

### Option A — Console for inspection; Grafana for ops and engineering (chosen)

- Pros: one coherent user experience with captures, thresholds and alarm actions together; Grafana used where it is strong.
- Cons: trend charts are built in the console rather than borrowed from Grafana.

### Option B — Grafana as the customer-facing analytics UI

- Pros: rich charts for free.
- Cons: no viewers for captures; separate login and permission model; weak tenant isolation for our shared cloud; inconsistent look.
- Rejected.

## Consequences

**Positive**

- Analysts work in one place; roles and tenancy apply consistently.

**Negative / costs we accept**

- We build and maintain trend views in the console.

**Follow-up work**

- Phase 2: monitoring Compose profile.

## Revisit when

- Customers ask for self-service dashboards beyond the console (consider phase 3 engineering dashboards for them).

## References

- Architecture Design Document: Phases; Analysis, thresholds, alarms and reports; UC-08 to UC-11, UC-26, UC-27
- Related: ADR-0021
