# Synthetic fixtures

Everything in this folder is **synthetic** test data (CLAUDE.md §5.2, fixture policy): made-up IDs, times and agent versions for protocol messages. Nothing here describes a real robot.

- `hello-envelope.json`: one whole `Envelope` carrying a `Hello`, in proto3 canonical JSON.
- `hello-envelope.bin`: the same `Envelope`, encoded by the TypeScript code. The TypeScript test checks that the current code still encodes it to these bytes; the Python test decodes it and compares it with the JSON field by field.

- `state-snapshot-v1-without-link.bin` (F-08): the example `StateSnapshot` of `src/examples.ts` without `link`, encoded by the code generated from the `.proto` files as they were before `LinkInfo` (field 15) was added. It stands for a robot whose software predates the field; the compatibility tests decode it. It is not rewritten by `UPDATE_FIXTURES`.

Regenerate the `.bin` after an intended change with `UPDATE_FIXTURES=1 pnpm --filter @humanagi/proto test`.
