# ADR-0042: A robot hostname on Nginx, and enrollment tokens that pin the robot CA

- **Status:** Accepted
- **Date:** 2026-12-17
- **Decision log:** none of its own; refines D-27 (Architecture Design Document)
- **Phase:** 1
- **Deciders:** Dragan Stankovski
- **Written in:** F-07 ([`docs/designs/F-07-robot-registration.md`](../designs/F-07-robot-registration.md), Technical Plan §4, §5, §8)
- **Amends:** ADR-0027 (the enrollment flow)
- **Amended by:** F-08 (2026-12-17; see the amendment below)

## Context

ADR-0027 has a robot enroll by sending a certificate request and a one-time token to `api` "through Nginx over HTTPS (server-authenticated TLS)", and receive its certificate and the CA chain. It does not say how the robot authenticates the server on that first call:

- The robot holds no CA yet: the chain arrives only in the enrollment answer.
- Nginx serves the console with a certificate the customer chooses (a public CA, a corporate CA, or the install's internal service CA), so its issuer is not known in advance.
- Today's onboarding copies a `ca.crt` to the robot by hand and compares fingerprints by eye ([`ROBOT_ONBOARDING.md`](../inputs/edge-comms-agent/docs/ROBOT_ONBOARDING.md)).
- Without a trust anchor, a man in the middle could take the token, enroll its own key, and give the robot a false CA chain that it would then trust for `robot-link`.
- ADR-0041 records that robots trust one chain for everything robot-facing: the robot CA intermediate signs the `robot-link` and `ingest` server certificates.

## Decision

Robots enroll on a **robot hostname**, a second `server` block in Nginx on port 443, chosen by SNI, with a certificate signed by the **robot CA intermediate**. It serves only robot-facing endpoints (`/v1/robot-enrollment` and below); the console hostname answers 404 for them.

- **The robot hostname must be a DNS name.** Clients send no SNI for an IP address, so a robot dialling an address would reach the console block. Robots resolve the name through the site's DNS or an `/etc/hosts` line.
- **The enrollment token carries a pin**: the SHA-256 of the robot CA root's subject public key info, and the robot hostname with its port.
- **First contact** (the pattern of kubeadm's `--discovery-token-ca-cert-hash`): the client fetches `GET /v1/robot-enrollment/ca` without verifying the server, hashes the returned root's public key, and compares it with the pin. Only on a match does it use that chain, with hostname checking, for the enrollment call. It offers no way to skip the check.
- **Configuration:** `ROBOT_HOSTNAME` (`name:port`, used by `api` in tokens) and `ROBOT_HOSTNAME_NAME` (the name alone, used by Nginx), because Compose cannot split one value.
- **Production:** F-29 issues the robot hostname's certificate from the robot CA intermediate at install, with the other robot-facing server certificates.

## Options considered

### Option A — Robot hostname with a robot CA certificate, pinned in the token (chosen)

- Pros: one trust anchor on the robot, the same root it uses for `robot-link` and `ingest`; the chain the robot downloads at enrollment is what the pin covers; one pasted string; the console certificate stays the customer's choice; ADR-0030 unchanged.
- Cons: robots need a DNS name or a hosts entry; a second server block and certificate.

### Option B — The internal service CA for the robot hostname

- Pros: a CA the install already has.
- Cons: two anchors on the robot; contradicts ADR-0041; widens ADR-0030's scope to the public edge.
- Why rejected: Option A gives one anchor at no extra cost.

### Option C — Copy and check `ca.crt` by hand (today's onboarding)

- Pros: no new endpoint.
- Cons: a second file to carry; a check by eye that is easy to skip.
- Why rejected: the pin does the check.

### Option D — The whole CA certificate inside the token

- Pros: no unverified first call.
- Cons: a token of about 800 characters, too long to paste reliably.
- Why rejected: the pin and a checked fetch give the same guarantee.

### Option E — A separate port, or the robot block as Nginx's default server

- Pros: robots could dial an IP address.
- Cons: a second published port and firewall rule on every install; or console users typing an address would land on the robot block.
- Why rejected for phase 1: a DNS name is a one-line requirement.

## Consequences

**Positive**

- A robot needs one string to enroll and trusts exactly one root afterwards.
- Robot traffic has its own hostname, which F-08 and F-12 can reuse for `robot-link` and `ingest`.

**Negative / costs we accept**

- Sites without DNS add a hosts line on each robot.
- Rotating the robot CA root (ADR-0027) voids unused tokens; they are valid 24 hours.

**Follow-up work**

- F-29: issue the robot hostname certificate at install; `.env` gains both hostname settings.
- F-33: the field enrollment client implements the first-contact check.

## Revisit when

- Sites cannot add a hosts entry or DNS name: a separate port (Option E).
- The robot-facing gRPC services need their own names or ports.

## Amendment from F-08 (2026-12-17)

The design of F-08 ([`docs/designs/F-08-robot-link.md`](../designs/F-08-robot-link.md), §11) amends this record. It uses the trigger this record names under "Revisit when": gRPC services need their own names or ports. Nothing above is rewritten.

1. **`robot-link` has its own port on the robot hostname.**
   - Robots reach `robot-link` on port 8443 of the robot hostname, published by the `robot-link` container. Nginx keeps 443 for enrollment and the console.
   - `robot-link` ends mutual TLS itself, so it reads the robot's client certificate directly (rule 13).
2. **A new network, `robot-edge`.** The published port sits on a new Compose network, `robot-edge` (bridge, IP masquerade off, like `edge`). `robot-link` accepts connections from robots and has no route out.
3. **The dev port is configurable.** In dev, Nginx already publishes 8443 (`HTTPS_PORT`), so `robot-link` is published on `ROBOT_LINK_PORT` (default 9443). Installs set 8443.
4. **Passthrough on 443 was rejected.** An Nginx `stream` passthrough would need a separate name, PROXY protocol for every listener and `real_ip` for the rate limits, and grpc-js has no PROXY-protocol support (F-08, Alternatives).

## Note from F-12 (2026-12-19)

From F-12 ([`docs/designs/F-12-upload-integrity.md`](../designs/F-12-upload-integrity.md), §12), robots reach `ingest` at the same robot hostname as `robot-link`, on port 8444, with a server certificate from the robot CA intermediate (`dev-robot-ca.sh ingest` in development).

## References

- ADR-0027, ADR-0030, ADR-0041
- Architecture Design Document: Network and security (Security controls)
- kubeadm join, `--discovery-token-ca-cert-hash`: https://kubernetes.io/docs/reference/setup-tools/kubeadm/kubeadm-join/
