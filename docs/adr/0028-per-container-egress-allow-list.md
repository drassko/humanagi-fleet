# ADR-0028: Outbound network access by per-container allow-list

- **Status:** Accepted
- **Date:** 2026-12-12
- **Decision log:** D-28 (Architecture Design Document)
- **Phase:** 1
- **Deciders:** Dragan Stankovski
- **Amends:** the egress statement in ADR-0021 ("the `exporter` is the only container with outbound internet access"). The rest of ADR-0021 stands.
- **Refined by:** ADR-0025 (`nginx` publishes its ports through an `edge` network with IP masquerade disabled, proven on Linux by the `compose-stack` CI job)

## Context

Rule 14 (CLAUDE.md) and the design document say the `exporter` is the only container with outbound internet access. Phase 1 features need more than that:

| Need | From | To |
| --- | --- | --- |
| Customer storage, webhooks, cloud sign-in for federated credentials (STS, Entra, Google) | `exporter` | HTTPS 443 |
| Alarm and escalation emails (F-22) | whoever sends them | SMTP relay, submission port 587, on the customer LAN or the internet |
| Keycloak's own emails (password reset, verification) | `keycloak` | the same SMTP relay |
| Entra ID sign-in over OIDC (server-to-server token and key calls) | `keycloak` | `login.microsoftonline.com` and similar, HTTPS 443 |
| LDAP federation | `keycloak` | customer LDAP server, LDAPS 636 |
| Optional analysis model downloads | workers | through a proxy |

Image pulls (online installs) and time sync happen at host level, not from containers, and are out of scope.

## Decision

Rule 14 becomes: **only the containers listed in the egress table reach anything outside the platform's Docker networks, and each only reaches the targets configured for it.** Data ports (PostgreSQL, object storage) are still never published.

**Egress table (phase 1)**

| Container | Allowed targets | Configured by |
| --- | --- | --- |
| `exporter` | Customer storage endpoints, webhook URLs, cloud sign-in endpoints for federated credentials (HTTPS 443); the SMTP relay (587) | Export profiles and webhook subscriptions (hosts derived automatically), plus `.env` for the SMTP relay |
| `keycloak` | The tenants' identity providers (HTTPS 443 for OIDC/SAML back-channel, LDAPS 636 for LDAP); the SMTP relay (587) | `.env` (identity provider hosts, SMTP relay) |
| Workers | The model-download proxy only, if one is configured | `.env` |
| All other containers (`api`, `robot-link`, `ingest`, `postgres`, `objectstore`, `backup`, `nginx`) | None | — |

**Email.** Application emails (alarm notifications and escalations) are jobs that the `exporter` sends through the configured SMTP relay, the same way it delivers webhooks. `api` never sends email directly. Keycloak sends its own account emails through the same relay.

**Enforcement, two layers:**

1. **Docker networks.** Every service sits on internal-only networks (`internal: true`). Only `exporter`, `keycloak` and (if a proxy is configured) the workers also join an `egress` network that can route out. A container without the `egress` network has no route out at all.
2. **Host firewall.** `humanagi install` and `humanagi upgrade` write rules into Docker's `DOCKER-USER` chain from the egress table: each container may reach only its configured hosts and ports, and everything else from the `egress` network is dropped and logged. Hosts derived from export profiles and webhook subscriptions are refreshed when those change (F-26, F-25).

**Testing.** A CI network test starts the stack and checks:

- every container outside the egress table cannot open any outbound connection
- `exporter` and `keycloak` can reach a configured test target but not an unconfigured one

## Options considered

### Option A — Per-container allow-list (chosen)

- Pros: no new container; each need is explicit and testable; Keycloak can use OIDC and LAN or cloud LDAP; email has one sender for application mail.
- Cons: Keycloak, a large Java service, has an outbound route (limited to configured hosts); host firewall rules are per install and depend on `humanagi` getting them right.

### Option B — One `egress` container (filtering forward proxy + SMTP relay)

- Pros: one enforcement and logging point for all outbound traffic.
- Cons: a twelfth container to run and patch; every SDK and Keycloak feature must honour proxy settings, which needs checking.
- Rejected by author: the extra container and the proxy-compatibility risk outweigh a single enforcement point in phase 1.

### Option C — Keep "exporter only"; exporter also relays Keycloak's email; Keycloak has no route out

- Pros: rule 14 barely changes.
- Cons: Entra ID only over SAML, LDAP only on the internal network; the exporter becomes a mail server.
- Rejected by author: customers requiring OIDC with Entra ID or a directory off the LAN could not be served.

## Consequences

**Positive**

- Every outbound path is listed, configured and tested; `api`, `robot-link`, `ingest` and the data services have no route out.
- Customers' IT teams get a short, exact list of outbound destinations per install.

**Negative / costs we accept**

- Two containers can reach outside instead of one. A compromised Keycloak can reach its configured identity providers and SMTP relay, but nothing else.
- Firewall rules live on the host and must be rewritten on every install, upgrade and destination change; a mistake fails closed (blocked), which shows up as failed exports, logins or emails rather than silent exposure.
- Host-level rules differ in managed clouds where Docker networking is replaced; the Helm chart (phase 3) needs its own NetworkPolicy equivalent.

**Follow-up work**

- F-00: Compose defines internal-only networks for all services and an `egress` network attached only to `exporter` and `keycloak` (no targets configured yet).
- F-04: Keycloak identity-provider and SMTP hosts in `.env`; LDAP and OIDC federation tested through the egress rules.
- F-22: alarm and escalation emails as `exporter` jobs; SMTP relay settings in `.env`.
- F-25 and F-26: derive allowed hosts from webhook subscriptions and export profiles; refresh firewall rules on change; CI network test as described above.
- F-29: `humanagi install` and `upgrade` write and verify the `DOCKER-USER` rules; `humanagi status` reports the effective egress table.

## Revisit when

- Customers or auditors ask for one logged outbound gateway (option B).
- Keycloak needs targets beyond identity providers and SMTP.
- Phase 2 adds outbound needs (Teams/Slack or CMMS webhooks, calendar integration, LoRaWAN network server).

## References

- CLAUDE.md §2 rule 14; Architecture Design Document: Network and security (Tables 6 and 7), System architecture (Table 4), Customer data integration
- ADR-0013 (Keycloak), ADR-0021 (push export and Data API)
