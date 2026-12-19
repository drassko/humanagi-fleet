# ADR-0043: `packages/robot-identity`, the shared robot identity code

- **Status:** Accepted
- **Date:** 2026-12-17
- **Decision log:** none of its own; refines D-25 and D-27 (Architecture Design Document)
- **Phase:** 1
- **Deciders:** Dragan Stankovski
- **Written in:** F-07 ([`docs/designs/F-07-robot-registration.md`](../designs/F-07-robot-registration.md), Technical Plan §1, §6, §9)
- **Amends:** ADR-0025 (the repository layout)

## Context

Several parts of the platform need the same robot identity code:

- `api` issues robot certificates (F-07) and builds enrollment tokens.
- `robot-sim`'s tests need certificates issued with the same profile as production, and already hold the identity parser (`packages/robot-sim/src/identity.ts`, F-06).
- `robot-link` (F-08) and `ingest` (F-12) read the robot's identity from its certificate.
- The stack test proves enrollment end to end with a client.

ADR-0025 fixes the layout; `packages/` holds shared TypeScript. None of the existing packages fits: `packages/shared` is browser-safe (the console imports it), and `packages/robot-sim` is for development and CI only.

## Decision

A new server-only TypeScript workspace package, `packages/robot-identity`, holds:

- the enrollment token format (encode, decode, the pin);
- the robot certificate profile and signer core (on `@peculiar/x509` and Node's WebCrypto);
- the robot identity parser (`robotIdentity`, `IdentityError`, `RobotIdentity`), moved from `robot-sim`, which re-exports it;
- under `./testing`, a test enrollment client, a test CSR builder and an in-memory test CA.

It is never imported by the console (an ESLint restriction). `@peculiar/x509` is a runtime dependency, so `api`'s production install includes it.

## Options considered

### Option A — A new server-only package (chosen)

- Pros: one implementation of the profile and the token for `api`, tests, and later F-08, F-12 and F-33's TypeScript parts; keeps Node-only code out of the browser-safe package.
- Cons: one more workspace package.

### Option B — Put it in `packages/shared`

- Pros: no new package.
- Cons: `packages/shared` is imported by the console and must stay browser-safe; X.509 and Node crypto do not belong there.
- Why rejected.

### Option C — Keep it inside `services/api`

- Pros: closest to its first user.
- Cons: `robot-sim`, `robot-link` and `ingest` cannot import from a service.
- Why rejected.

## Consequences

**Positive**

- The certificate profile tested in unit tests is the one production signs with.

**Negative / costs we accept**

- A package whose `./testing` export contains test-only code; it must never be imported from production code paths.

**Follow-up work**

- F-08 and F-12 use `robotIdentity` to read the client certificate.

## Revisit when

- The robot side gains a TypeScript component that needs the token format: it may move to a package both sides import.

## Note from F-12 (2026-12-19)

F-12 ([`docs/designs/F-12-upload-integrity.md`](../designs/F-12-upload-integrity.md), §7) moves `robot-link`'s certificate cache (`CertificateCache`, `failsClosed`) and peer-identity checks into this package (server-only exports `./cache` and `./peer`), so `ingest` uses the same code. The only change is an `eventPrefix` option (default `robot_link`).

## References

- ADR-0025, ADR-0027, ADR-0041
