import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { bytesV1, hashV1, type HashInput } from "./hash.js";

interface Vector {
  name: string;
  input: Record<string, string | null>;
  bytes_hex: string;
  hash_hex: string;
}
const vectors = (
  JSON.parse(
    readFileSync(
      new URL("../../test/fixtures/synthetic/hash-vectors.json", import.meta.url),
      "utf8",
    ),
  ) as { vectors: Vector[] }
).vectors;

const big = (v: string | null) => (v === null ? null : BigInt(v));

function inputOf(v: Vector): HashInput {
  const i = v.input;
  return {
    chain: i["chain"] ?? null,
    seq: BigInt(i["seq"] ?? "0"),
    recordedAtUs: BigInt(i["recorded_at_us"] ?? "0"),
    actorKind: i["actor_kind"] ?? "",
    actorId: i["actor_id"] ?? null,
    onBehalfOf: i["on_behalf_of"] ?? null,
    requestId: i["request_id"] ?? "",
    action: i["action"] ?? "",
    stage: i["stage"] ?? "",
    correlatesSeq: big(i["correlates_seq"] ?? null),
    targetKind: i["target_kind"] ?? "",
    targetId: i["target_id"] ?? null,
    reason: i["reason"] ?? null,
    detailsText: i["details_text"] ?? "{}",
    prevHash: Buffer.from(i["prev_hash_hex"] ?? "", "hex"),
  };
}

describe("hash version 1 in TypeScript", () => {
  it("has six vectors", () => expect(vectors).toHaveLength(6));

  it.each(vectors.map((v) => [v.name, v] as const))("matches the vector: %s", (_name, v) => {
    expect(bytesV1(inputOf(v)).toString("hex")).toBe(v.bytes_hex);
    expect(hashV1(inputOf(v)).toString("hex")).toBe(v.hash_hex);
  });
});
