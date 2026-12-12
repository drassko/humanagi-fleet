# ADR-0018: No fixed limit on robots per site; retention and storage set per licence tier

- **Status:** Accepted
- **Date:** 2026-11-25
- **Decision log:** D-18
- **Phase:** 1
- **Deciders:** Dragan Stankovski

## Context

Customers range from one robot on one site to fleets across several plants. Raw sensor data (thermal frames, audio, images, point clouds) grows quickly, and storage is the main running cost. A hard-coded robot limit would force architecture changes as customers grow, and one retention policy cannot fit everyone.

## Decision

- No fixed limit on robots per site; capacity is sized per install (NFR-05). Services are stateless, and workers are added as needed.
- A signed licence file sets robots, sites, modules, retention and storage tier, and is checked offline (so it works air-gapped).
- Retention defaults to 12 months and storage to 10 TB, and can be set per customer.
- Retention is enforced by TimescaleDB retention policies and object lifecycle rules; integrations and rate limits are also governed by the licence.

## Options considered

### Option A — Licence-driven limits, no architectural robot limit (chosen)

- Pros: commercial flexibility without code changes; the cost driver (storage) is what the licence controls.
- Cons: capacity planning per install is our responsibility.

### Option B — Fixed tiers with hard robot limits built into the design

- Pros: simple pricing.
- Cons: architecture tied to commercial packaging; awkward upgrades.
- Rejected.

### Option C — Unlimited retention

- Pros: no decisions for customers.
- Cons: unbounded storage cost and privacy exposure (e.g. PPE images).
- Rejected.

## Consequences

**Positive**

- Sales can package retention and storage without engineering involvement.

**Negative / costs we accept**

- The licence file and its offline check must be tamper-resistant.

**Follow-up work**

- Decide which retention tiers to sell (open question).
- Capacity sizing guide per number of robots and patrols per day.

## Revisit when

- A customer's fleet outgrows a single install's capacity even after scaling steps (ADR-0002).

## References

- Architecture Design Document: Deployment (Licensing and updates); NFR-05, NFR-06; Open questions
- Related: ADR-0002, ADR-0009
