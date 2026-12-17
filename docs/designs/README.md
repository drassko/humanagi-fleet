# Feature designs (EGM)

Approved per-feature designs from the EGM workflow, one file per backlog item: `<item-id>-<slug>.md`, for example `F-08-robot-link.md`.

- **Full items** save the approved design document from `/egm:egm-draft` and `/egm:egm-review`.
- **Lite items** save the approved `egm_lite_checklist.md` from `/egm:egm-lite`, and save it again after the diff review if the checklist changed.

- A design refines the Architecture Design Document (`../architecture/architecture-design.md`) for one feature; it may not contradict it or the ADRs without a new ADR.
- Each design cites the architecture sections, decisions (D-xx) and backlog acceptance criteria it covers.
- Only designs approved by a person are saved here. Drafts and concept briefs stay out of `main`.
- Run `/egm:egm-drift-report` on this folder after each milestone.
- Files named `RFC-<slug>.md` are brainstorm briefs published for team feedback. They are not approved backlog-item designs, and the drift report skips them.

## Index

| Design | Item | Status | Date | Author |
| --- | --- | --- | --- | --- |
| [F-00-repository-scaffolding.md](F-00-repository-scaffolding.md) | F-00 Repository scaffolding (Lite) | Approved, built | 2026-12-12 | Dragan Stankovski |
| [F-01-design-system.md](F-01-design-system.md) | F-01 Design system package (Full) | Done (built in six phases; composition stories reviewed by a person in both themes; CI green 2026-12-13) | 2026-12-13 | Dragan Stankovski |
| [F-02-console-shell.md](F-02-console-shell.md) | F-02 Console shell (Full) | Done (built in six phases; shell reviewed by a person in both themes and at narrow widths; CI green 2026-12-14) | 2026-12-14 | Dragan Stankovski |
| [F-03-tenancy-rls.md](F-03-tenancy-rls.md) | F-03 Tenancy and row-level security (Full) | Done (built in five phases; CI green 2026-12-13) | 2026-12-13 | Dragan Stankovski |
| [F-04-keycloak-login.md](F-04-keycloak-login.md) | F-04 Keycloak login and roles (Full) | Done (built in seven phases; Keycloak pages reviewed by the author in both themes; CI green 2026-12-15) | 2026-12-14 | Dragan Stankovski |
| [F-05-audit-log.md](F-05-audit-log.md) | F-05 Audit log (Full) | Done (built in four phases; EGM review stages 5–9 resolved; CI green 2026-12-14) | 2026-12-14 | Dragan Stankovski |
| [F-31-users-roles-sites.md](F-31-users-roles-sites.md) | F-31 Users, roles and sites admin (Full) | Approved, built | 2026-12-15 | Dragan Stankovski |
| [F-39-super-admin-create-tenant.md](F-39-super-admin-create-tenant.md) | F-39 Super admin: create tenant and first tenant admin (Full) | Done (built in six phases; CI green 2026-12-16; drift report 2026-12-16 resolved) | 2026-12-15 | Dragan Stankovski |
| [F-06-protobuf-contract.md](F-06-protobuf-contract.md) | F-06 Protobuf contract and simulated robot (Full) | Done (built in three phases; CI green 2026-12-16) | 2026-12-16 | Dragan Stankovski |
| [F-07-robot-registration.md](F-07-robot-registration.md) | F-07 Robot registration and certificates (Full) | Done. Review history: brainstorm with a seven-lens Goldfish review; `/egm:egm-review` round 1 (Stages 5–9, 2026-12-17) found 7 blockers in the plan; the author decided 8 scope questions (robot CA for the robot hostname, tenant admins issue tokens, field client and self-renewal to F-33, cache to F-08, DNS name required, retire clears the site link, live refresh in F-10) and the design was revised; a Stage 9 re-audit found no remaining blockers of round 1 and 23 further fixes, applied. Review concluded; approved 2026-12-17; built in two phases, deviations recorded in its build notes; done (CI green) | 2026-12-17 | Dragan Stankovski |
| [F-09-live-events.md](F-09-live-events.md) | F-09 Live events and WebSocket (Lite) | Done (three spec and four diff reviews; CI green) | 2026-12-16 | Dragan Stankovski |
| [F-41-robot-shim.md](F-41-robot-shim.md) | F-41 Robot-side shim for today's agent (Full) | Approved 2026-12-17; done 2026-12-17 (Phases 1–3 and the drift fixes, CI green). Brainstorm with a review by seven reviewer personas (36 findings) and a TLS 1.3 spike; `/egm:egm-review` round 1 (Stages 5–9, 46 merged issues) and a Stage 9 re-audit (20 issues), all resolved; the field cutover moves to a new item, F-42 | 2026-12-17 | Dragan Stankovski |
| [F-08-robot-link.md](F-08-robot-link.md) | F-08 robot-link service (Full) | Approved 2026-12-17; built in four phases, deviations recorded in its build notes; the drift report of 2026-12-17 fixed; done (CI green). Revised after `/egm:egm-review` round 1 (Stages 5–9; 41 merged issues, 5 blockers; the author kept the outage exception tightened, 200 robots with the pose-rate setting and poses on their own channel, and all seven verbs; every other fix applied); a Stage 9 re-audit found two more blockers, resolved by the author (a link-test container with the Docker socket, routes nested under the site). Brainstorm with a seven-lens review; the author decided 10 scope questions (all seven verbs, outage exception with a 15-minute ceiling, port 8443, 1 Hz pose events with a per-install rate, link fields in v1, 200-robot sizing, row + NOTIFY handoff, `succeeded` = queued plus `expired`, shared `@humanagi/db` package, one design in four phases) and, while drafting, presence in its own table, named exempt methods and an in-memory buffer for answers during an outage | 2026-12-17 | Dragan Stankovski |
| [F-10-fleet-dashboard.md](F-10-fleet-dashboard.md) | F-10 Fleet overview and robot dashboard (Full) | Approved 2026-12-18. Drafted 2026-12-17 after a brainstorm with a seven-lens Goldfish review (the author decided 8 scope questions: only End mission, Stop and Reset; all sites; live waypoint progress; a `robot-sim`-only dev fleet with the shim covered by tests; Stop 30 s and Reset 10 s; End mission labelled from its declared effect; a shim-only stop-reason fix; Offline within 20 s or 65 s). `/egm:egm-review` round 1 (Stages 5–9, 2026-12-18) found 3 blockers; the author decided 7 questions (cards keyed by robot with a 20 s fleet re-read; the shim test on the host; a narrowed dev fleet; Reset in the command bar; no progress rate limit; an audited dev fleet; real guided runs) and every other fix was applied; a Stage 9 re-audit (round 2) found no remaining blockers and 14 further fixes, applied. Review concluded (re-audit cap reached); approved 2026-12-18 | 2026-12-18 | Dragan Stankovski |
| [RFC-F-06-robot-protocol.md](RFC-F-06-robot-protocol.md) | F-06 brainstorm brief: robot protocol v1, the robot-side shim for today's agent | RFC | 2026-12-16 | Dragan Stankovski |
| [RFC-m1-identity-tenancy.md](RFC-m1-identity-tenancy.md) | M0 + M1 brainstorm brief | RFC | 2026-12-13 | Dragan Stankovski |
| [RFC-m1-keycloak-spike.md](RFC-m1-keycloak-spike.md) | Keycloak 26.8.2 spike for M1 | RFC | 2026-12-13 | Dragan Stankovski |
| [RFC-starter-kit-readiness.md](RFC-starter-kit-readiness.md) | Starter kit readiness brief | RFC | 2026-12-12 | Dragan Stankovski |
