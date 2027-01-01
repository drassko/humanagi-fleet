# Synthetic fixtures

Everything in this folder is **synthetic** test data (CLAUDE.md §5.2, fixture policy): made-up IDs, times and agent versions for protocol messages. Nothing here describes a real robot.

- `hello-envelope.json`: one whole `Envelope` carrying a `Hello`, in proto3 canonical JSON.
- `hello-envelope.bin`: the same `Envelope`, encoded by the TypeScript code. The TypeScript test checks that the current code still encodes it to these bytes; the Python test decodes it and compares it with the JSON field by field.

- `state-snapshot-v1-without-link.bin` (F-08): the example `StateSnapshot` of `src/examples.ts` without `link`, encoded by the code generated from the `.proto` files as they were before `LinkInfo` (field 15) was added. It stands for a robot whose software predates the field; the compatibility tests decode it. It is not rewritten by `UPDATE_FIXTURES`.

Regenerate the `.bin` after an intended change with `UPDATE_FIXTURES=1 pnpm --filter @humanagi/proto test`.

F-18a (mission delivery, ADR-0062):

- `map-registry.bin`, `delivery-ack.bin`: the `MapRegistry` and `DeliveryAck` examples of `src/examples.ts`, encoded by the TypeScript code; compatibility fixtures for Envelope fields 18 and 31.
- `delivery-offer.bin`: a `DeliveryOffer` whose `manifest` is the `DeliveryManifest` example and whose `signature` is Ed25519 over those manifest bytes, made with a **synthetic test key**: the 32-byte seed `0x42` repeated 32 times. Its raw public key is `2152f8d19b791d24453242e15f2eab6cb7cffa7b6a5ed30097960e069881db12` and its key ID `3097e2dee2cb4a34`. Never use this key outside tests. The shim's Python tests verify the signature over the bytes as received (`edge/shim/tests/unit/test_keys.py`).
- `hello-envelope.json` carries `features: [FEATURE_DELIVERY_V1]` and one signing key ID since F-18a; `hello-envelope.bin` was regenerated.
