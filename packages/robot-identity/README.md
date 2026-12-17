# @humanagi/robot-identity

Robot identity code shared by the platform (F-07, [ADR-0043](../../docs/adr/0043-robot-identity-package.md)). **Server-only:** it uses Node's crypto and must never be imported by the console (an ESLint rule enforces this).

| Module | What it holds | Used by |
| --- | --- | --- |
| `token.ts` | The enrollment token format `hfe1.<tenant>.<token id>.<secret>.<host>.<pin>.<check>`, the CA pin, the secret hash ([ADR-0042](../../docs/adr/0042-robot-hostname-and-pinned-enrollment.md)) | `api` (issue, enroll), the test client |
| `profile.ts` | The robot certificate profile and signer core (ADR-0041): CSR checks, `issueRobotCertificate` | `api`'s signer, tests |
| `identity.ts` | `robotIdentity` (reads tenant and robot from a certificate's URI SAN) and `robotUri` | `robot-sim`, later `robot-link` and `ingest` |
| `testing/` (export `./testing`) | `makeTestCa` (an in-memory root and intermediate), `makeTestCsr`, `enrollForTest` (the test enrollment client) | tests only, never production code |

`@peculiar/x509` needs the `reflect-metadata` polyfill loaded first; the modules here import it, and a test that imports `@peculiar/x509` itself must import `reflect-metadata` before it.

The field enrollment client that runs on robots is F-33's; `enrollForTest` only proves the contract.

Test data under `fixtures/synthetic/` is synthetic (CLAUDE.md §5.2).
