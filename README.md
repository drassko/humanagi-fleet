# HumanAGI Fleet

Multi-tenant platform to monitor, dispatch and report on Unitree inspection quadrupeds and humanoid Meet & Greet robots, on our cloud or self-hosted, from the same container images. "HumanAGI Fleet" is a working name.

This repository starts as a **starter kit for building with Claude Code and the EGM plugin**. It contains the specifications only; code is added feature by feature.

## What is here

| Path | Contents |
| --- | --- |
| `CLAUDE.md` | Instructions Claude Code loads in every session: rules, architecture, contracts, feature specs, UI design system, EGM workflow |
| `docs/architecture/` | Architecture Design Document (source of truth) and the architecture diagram (draw.io + PNG) |
| `docs/adr/` | Architecture Decision Records (D-01 … D-37; D-31 to D-36 reserved) and a template |
| `docs/backlog.md` | Phase 1 build order (F-00 … F-30) with acceptance criteria and EGM mode |
| `docs/design-system/` | Tokens (`tokens.css`), component styles and guidelines |
| `docs/screens/` | 7 key screens as PNG in dark and light themes, plus HTML source |
| `docs/inputs/` | Checklist of material the team must add (existing edge code and protos, sample maps, sensor data) |
| `docs/designs/` | Approved per-feature designs from EGM (filled as work proceeds) |
| `.claude/settings.json` | Shared Claude Code permissions (build/test commands allowed, secrets denied, pushes ask) |
| `.gitignore` | Keeps secrets, build output and EGM scratch files (`concepts_brief.md`, `design_draft.md`) out of Git |

`deploy/compose/.env.example` (development environment template, no real secrets) is created by backlog item F-00.

## Getting started

1. Create the Git repository from this folder with default branch `main` (`git init -b main`), commit the starter kit as the first commit, and push it to your Git host. F-00 assumes this.
2. Add the inputs listed in `docs/inputs/README.md` (each backlog item's `Inputs:` line says which it needs; items 1–3 are the first that block, before F-06).
3. Install Claude Code and the EGM plugin:
   ```sh
   claude plugin marketplace add google/elephant-goldfish-model
   claude plugin install egm@egm
   ```
4. Start Claude Code in the repository root and begin with backlog item **F-00** (scaffolding, EGM Lite), then **F-01** (design system, EGM Full).
5. Review and approve each EGM design before implementation; approved designs go to `docs/designs/`.

## Prerequisites on the development machine

Docker with Compose, Node.js 24 LTS with pnpm 10, uv (it installs Python 3.12 for the workers), Git, and `buf` (`brew install uv bufbuild/buf/buf` on macOS). A GPU is optional (only for the GPU worker).

`pnpm install` installs the TypeScript workspaces; `pnpm dev` generates local dev secrets and certificates and the development robot CA (it needs OpenSSL 3; on macOS `brew install openssl@3`), applies the database migrations and role logins, starts the dev stack and waits until every service is healthy; the API then answers at `https://localhost:8443/v1/health`. `pnpm lint`, `pnpm typecheck`, `pnpm test` and `pnpm test:db` run the checks CI runs; `pnpm test:db` runs the database tenancy tests inside the Docker network, because the database is not published outside it.
