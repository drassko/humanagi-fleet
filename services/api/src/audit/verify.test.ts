import { describe, expect, it } from "vitest";
import type { AuditRow } from "../db/index.js";
import type { AnchorPoint } from "./anchors.js";
import { hashInputOf, hashV1 } from "./hash.js";
import { compareAnchors, verifyRows } from "./verify.js";

const CHAIN = "5a1e0c4b-7d2a-4f3e-8b6c-1a2b3c4d5e01";

/** A valid chain of `n` rows in memory, hashed with the real version 1 layout. */
function chainOf(n: number): AuditRow[] {
  const rows: AuditRow[] = [];
  let prev: Buffer = Buffer.alloc(32, 7);
  for (let i = 1; i <= n; i += 1) {
    const row: AuditRow = {
      seq: BigInt(i),
      hashVersion: 1,
      recordedAtUs: 1_797_242_400_000_000n + BigInt(i),
      actorKind: "system",
      actorId: null,
      onBehalfOf: null,
      requestId: `req-${i}`,
      action: "audit.chain.opened",
      stage: "done",
      correlatesSeq: null,
      targetKind: "tenant",
      targetId: null,
      reason: null,
      detailsText: "{}",
      prevHash: prev,
      hash: Buffer.alloc(0),
    };
    row.hash = hashV1(hashInputOf(CHAIN, row));
    rows.push(row);
    prev = row.hash;
  }
  return rows;
}

async function* paged(rows: AuditRow[]) {
  await Promise.resolve();
  yield rows;
}

const start = { seq: 0n, hash: null };

describe("verifyRows", () => {
  it("accepts a valid chain and returns the last position", async () => {
    const rows = chainOf(5);
    expect(await verifyRows(paged(rows), CHAIN, start, 5n)).toEqual({
      ok: true,
      lastSeq: 5n,
      lastHash: rows[4]?.hash,
      rows: 5,
    });
  });

  it("stops at upTo", async () => {
    const result = await verifyRows(paged(chainOf(5)), CHAIN, start, 3n);
    expect(result).toMatchObject({ ok: true, lastSeq: 3n });
  });

  it("reports an edited row as hash_mismatch", async () => {
    const rows = chainOf(5);
    rows[2] = { ...(rows[2] as AuditRow), detailsText: '{"x": 1}' };
    expect(await verifyRows(paged(rows), CHAIN, start, 5n)).toMatchObject({
      ok: false,
      seq: 3n,
      reason: "hash_mismatch",
    });
  });

  it("reports a deleted middle row as seq_gap", async () => {
    const rows = chainOf(5);
    rows.splice(2, 1);
    expect(await verifyRows(paged(rows), CHAIN, start, 5n)).toMatchObject({
      ok: false,
      seq: 3n,
      reason: "seq_gap",
    });
  });

  it("reports two swapped rows (their seq values exchanged)", async () => {
    const rows = chainOf(5);
    const a = rows[1] as AuditRow;
    const b = rows[2] as AuditRow;
    rows[1] = { ...b, seq: 2n };
    rows[2] = { ...a, seq: 3n };
    const result = await verifyRows(paged(rows), CHAIN, start, 5n);
    expect(result.ok).toBe(false);
  });

  it("reports a wrong prev_hash as link_mismatch, and an unknown version", async () => {
    const rows = chainOf(3);
    expect(
      await verifyRows(paged(rows), CHAIN, { seq: 0n, hash: Buffer.alloc(32) }, 3n),
    ).toMatchObject({ ok: false, seq: 1n, reason: "link_mismatch" });
    rows[1] = { ...(rows[1] as AuditRow), hashVersion: 2 };
    expect(await verifyRows(paged(rows), CHAIN, start, 3n)).toMatchObject({
      ok: false,
      seq: 2n,
      reason: "unknown_hash_version",
    });
  });

  it("detects a hash computed for another chain", async () => {
    expect(await verifyRows(paged(chainOf(2)), null, start, 2n)).toMatchObject({
      ok: false,
      reason: "hash_mismatch",
    });
  });
});

describe("compareAnchors", () => {
  const stored = new Map<bigint, Buffer>([
    [1n, Buffer.alloc(32, 1)],
    [2n, Buffer.alloc(32, 2)],
  ]);
  async function* points(list: AnchorPoint[]) {
    await Promise.resolve();
    yield* list;
  }
  const lookup = (chain: string, seqs: bigint[]) =>
    Promise.resolve(
      chain === "gone"
        ? new Map<bigint, Buffer>()
        : new Map(
            seqs.flatMap((s) => (stored.has(s) ? [[s, stored.get(s) as Buffer] as const] : [])),
          ),
    );

  it("finds nothing when every anchored hash matches", async () => {
    const found = [];
    for await (const m of compareAnchors(
      points([
        { chain: "a", seq: 1n, hash: Buffer.alloc(32, 1), line: 1 },
        { chain: "a", seq: 2n, hash: Buffer.alloc(32, 2), line: 2 },
        { chain: "a", seq: 2n, hash: Buffer.alloc(32, 2), line: 3 },
      ]),
      lookup,
    ))
      found.push(m);
    expect(found).toEqual([]);
  });

  it("reports a different hash, a missing row and a missing chain", async () => {
    const found = [];
    for await (const m of compareAnchors(
      points([
        { chain: "a", seq: 1n, hash: Buffer.alloc(32, 9), line: 1 },
        { chain: "a", seq: 5n, hash: Buffer.alloc(32, 5), line: 1 },
        { chain: "gone", seq: 1n, hash: Buffer.alloc(32, 1), line: 1 },
      ]),
      lookup,
    ))
      found.push([m.point.chain, m.point.seq, m.reason]);
    expect(found).toEqual([
      ["a", 1n, "anchor_mismatch"],
      ["a", 5n, "truncated"],
      ["gone", 1n, "truncated"],
    ]);
  });

  it("looks points up in batches of at most 1,000 per chain", async () => {
    const sizes: number[] = [];
    const many = Array.from({ length: 2_500 }, (_, i) => ({
      chain: "a",
      seq: BigInt(i + 1),
      hash: Buffer.alloc(32),
      line: i + 1,
    }));
    for await (const mismatch of compareAnchors(points(many), (_chain, seqs) => {
      sizes.push(seqs.length);
      return Promise.resolve(new Map(seqs.map((s) => [s, Buffer.alloc(32)] as const)));
    }))
      expect(mismatch).toBeUndefined();
    expect(sizes).toEqual([1_000, 1_000, 500]);
  });
});
