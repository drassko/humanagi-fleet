/**
 * Chain verification in TypeScript (F-05, Technical Plan §8): the row checks,
 * the streaming anchor comparison, and the whole verifier the CLI runs.
 */
import type { Logger } from "@humanagi/shared";
import type { AuditRow, BreakReason, Db } from "../db/index.js";
import {
  entriesOf,
  PLATFORM,
  pointsOf,
  readAnchorFile,
  parseAnchorLine,
  type AnchorPoint,
  type ChainKey,
} from "./anchors.js";
import { chainAccess, checkChain, checkChainSet, recordBreak } from "./chains.js";
import { hashInputOf, hashV1 } from "./hash.js";
import { readFile } from "node:fs/promises";

export type VerifyResult =
  | { ok: true; lastSeq: bigint; lastHash: Buffer | null; rows: number }
  | { ok: false; seq: bigint; reason: BreakReason; rows: number };

/**
 * Checks rows after `from` up to `upTo`: no gap, known hash version, each
 * prev_hash equal to the previous row's hash (when known), each hash
 * recomputed. `from.hash` is null when the first link cannot be checked here
 * (a tenant chain's row 1 links to the platform: the chain-set check).
 */
export async function verifyRows(
  rows: AsyncIterable<AuditRow[]>,
  chain: string | null,
  from: { seq: bigint; hash: Buffer | null },
  upTo: bigint,
): Promise<VerifyResult> {
  let expected = from.seq + 1n;
  let prev = from.hash;
  let count = 0;
  for await (const page of rows) {
    for (const row of page) {
      if (row.seq > upTo) return { ok: true, lastSeq: expected - 1n, lastHash: prev, rows: count };
      count += 1;
      if (row.seq !== expected) return { ok: false, seq: expected, reason: "seq_gap", rows: count };
      if (row.hashVersion !== 1) {
        return { ok: false, seq: row.seq, reason: "unknown_hash_version", rows: count };
      }
      if (prev !== null && !row.prevHash.equals(prev)) {
        return { ok: false, seq: row.seq, reason: "link_mismatch", rows: count };
      }
      if (!hashV1(hashInputOf(chain, row)).equals(row.hash)) {
        return { ok: false, seq: row.seq, reason: "hash_mismatch", rows: count };
      }
      prev = row.hash;
      expected += 1n;
    }
  }
  return { ok: true, lastSeq: expected - 1n, lastHash: prev, rows: count };
}

export interface AnchorMismatch {
  point: AnchorPoint;
  reason: "truncated" | "anchor_mismatch";
}

export const LOOKUP_BATCH = 1_000;

/**
 * Streams anchor points and checks each against the database in batches of
 * 1,000 per chain, so memory stays small whatever the files' size. A point
 * whose row is missing (or whose chain is gone) is `truncated`; a different
 * hash is `anchor_mismatch`.
 */
export async function* compareAnchors(
  points: AsyncIterable<AnchorPoint>,
  lookup: (chain: ChainKey, seqs: bigint[]) => Promise<Map<bigint, Buffer>>,
): AsyncGenerator<AnchorMismatch> {
  const batches = new Map<ChainKey, Map<bigint, AnchorPoint>>();
  async function* flush(chain: ChainKey): AsyncGenerator<AnchorMismatch> {
    const batch = batches.get(chain);
    if (batch === undefined || batch.size === 0) return;
    batches.delete(chain);
    const found = await lookup(chain, [...batch.keys()]);
    for (const [seq, point] of batch) {
      const hash = found.get(seq);
      if (hash === undefined) yield { point, reason: "truncated" };
      else if (!hash.equals(point.hash)) yield { point, reason: "anchor_mismatch" };
    }
  }
  for await (const point of points) {
    let batch = batches.get(point.chain);
    if (batch === undefined) {
      batch = new Map();
      batches.set(point.chain, batch);
    }
    const seen = batch.get(point.seq);
    // The same position anchored twice with different hashes is itself a mismatch.
    if (seen !== undefined && !seen.hash.equals(point.hash)) {
      yield { point, reason: "anchor_mismatch" };
      continue;
    }
    batch.set(point.seq, point);
    if (batch.size >= LOOKUP_BATCH) yield* flush(point.chain);
  }
  for (const chain of [...batches.keys()]) yield* flush(chain);
}

export const DEFAULT_LOCK_KEY = "humanagi.audit.anchor";

export interface VerifierOptions {
  db: Db;
  /** Anchor files to compare against. */
  anchors?: string[];
  /** Start each chain at the last line of this file, a copy held off the host. */
  fromAnchor?: string;
  lockKey?: string;
  logger: Pick<Logger, "error" | "info">;
  /** Where the report lines go (the CLI prints them). */
  out?: (line: string) => void;
  pollMs?: number;
  maxWaitMs?: number;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The whole verifier: waits for the runner's lock, checks every chain, the
 * chain set and the anchors, prints one line per chain and a summary, and
 * returns 0 (ok), 1 (broken) or 2 (could not run).
 */
export async function runVerifier(options: VerifierOptions): Promise<0 | 1 | 2> {
  const out = options.out ?? ((line: string) => console.log(line));
  const anchors = options.anchors ?? [];
  const requestId = `audit-verify:${new Date().toISOString()}`;
  try {
    let from: Map<ChainKey, { seq: bigint; hash: Buffer }> | undefined;
    if (options.fromAnchor !== undefined) {
      const lines = (await readFile(options.fromAnchor, "utf8")).split("\n").reverse();
      const line = lines.map((t) => (t.trim() === "" ? null : parseAnchorLine(t))).find((l) => l);
      if (!line) {
        out(`${options.fromAnchor}: no valid anchor line`);
        return 2;
      }
      from = new Map(
        [...entriesOf(line)].map(([k, e]) => [
          k,
          { seq: BigInt(e.seq), hash: Buffer.from(e.hash, "hex") },
        ]),
      );
    }

    const deadline = Date.now() + (options.maxWaitMs ?? 600_000);
    for (;;) {
      const result = await options.db.withExclusiveRun(options.lockKey ?? DEFAULT_LOCK_KEY, () =>
        verifyAll(options.db, anchors, from, requestId, out),
      );
      if (result !== null) return result;
      if (Date.now() >= deadline) {
        out("could not take the anchor runner's lock; try again later");
        return 2;
      }
      await sleep(options.pollMs ?? 5_000);
    }
  } catch (err) {
    options.logger.error({ err }, "audit verifier could not run");
    out(`could not run: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
}

async function verifyAll(
  db: Db,
  anchors: string[],
  from: Map<ChainKey, { seq: bigint; hash: Buffer }> | undefined,
  requestId: string,
  out: (line: string) => void,
): Promise<0 | 1 | 2> {
  let broken = false;
  const chains = await db.auditChains();
  const keys = [PLATFORM, ...chains.map((c) => c.tenantId)];

  for (const key of keys) {
    const result = await checkChain(chainAccess(db, key, requestId), {
      from: from?.get(key) ?? "start",
      budget: Infinity,
      recordStatus: "breaks",
    });
    if (result.kind === "missing") {
      out(`${key}: MISSING (chain_missing)`);
      broken = true;
    } else if (result.kind === "broken") {
      out(`${key}: BROKEN at seq ${result.seq} (${result.reason})`);
      broken = true;
    } else {
      out(`${key}: ok up to seq ${result.reached.seq} (${result.rows} rows checked)`);
    }
  }

  for (const problem of await checkChainSet(db, requestId)) {
    out(`${problem.chain}: BROKEN (${problem.reason})`);
    broken = true;
  }

  if (anchors.length > 0) {
    let parsed = 0;
    async function* points(): AsyncGenerator<AnchorPoint> {
      for (const file of anchors) {
        for await (const { lineNo, line } of readAnchorFile(file)) {
          if (line === null) {
            out(`${file}:${lineNo}: unparseable anchor line, skipped`);
            continue;
          }
          parsed += 1;
          yield* pointsOf(line, lineNo);
        }
      }
    }
    const known = new Set(keys);
    const lookup = (chain: ChainKey, seqs: bigint[]) =>
      known.has(chain)
        ? chainAccess(db, chain, requestId).rowsAt(seqs)
        : Promise.resolve(new Map<bigint, Buffer>());
    const reported = new Set<ChainKey>();
    for await (const m of compareAnchors(points(), lookup)) {
      broken = true;
      out(
        `${m.point.chain}: BROKEN at anchored seq ${m.point.seq} (${m.reason}, line ${m.point.line})`,
      );
      if (known.has(m.point.chain) && !reported.has(m.point.chain)) {
        reported.add(m.point.chain);
        await recordBreak(chainAccess(db, m.point.chain, requestId), m.point.seq, m.reason);
      }
    }
    if (parsed === 0) {
      out("no valid anchor line in the given files");
      return 2;
    }
  }

  out(broken ? "audit log: BROKEN" : "audit log: ok");
  return broken ? 1 : 0;
}
