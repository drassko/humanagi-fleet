# Synthetic fixtures — not real data

Everything in this folder is invented for local development and tests (fixture policy, CLAUDE.md §5.2).

The dev realm is no longer imported from a file: `pnpm dev` runs the realm script (`realm-provision`, F-04), and people are created with the bootstrap commands (`pnpm platform:create-super-admin`, `pnpm tenant:create`). See `services/api/README.md`.
