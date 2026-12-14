/**
 * Checking one chain, sweeping old rows, and the chain-set checks (F-05,
 * Technical Plan §7 and §8). Shared by the anchor runner and the verifier.
 */
import type { AuditRow, BreakReason, ChainStatus, Db, StatusUpdate } from "../db/index.js";
import { PLATFORM, type ChainKey } from "./anchors.js";
import { verifyRows } from "./verify.js";

const PAGE = 1_000;
const ZERO_HASH = Buffer.alloc(32);

/** One chain, tenant or platform, behind the same interface. */
export interface ChainAccess {
  key: ChainKey;
  /** The tenant ID hashed into the rows, or null for the platform chain. */
  chainId: string | null;
  status(): Promise<ChainStatus | null>;
  page(afterSeq: bigint, limit: number): Promise<AuditRow[]>;
  rowsAt(seqs: bigint[]): Promise<Map<bigint, Buffer>>;
  record(update: StatusUpdate): Promise<void>;
}

export function chainAccess(db: Db, key: ChainKey, requestId: string): ChainAccess {
  if (key === PLATFORM) {
    return {
      key,
      chainId: null,
      status: () => db.platformAuditStatus(),
      page: (after, limit) => db.platformAuditPage(after, limit),
      rowsAt: (seqs) => db.platformAuditRowsAt(seqs),
      record: (u) => db.recordPlatformAuditStatus(u),
    };
  }
  return {
    key,
    chainId: key,
    status: () => db.auditChainStatus(key, requestId),
    page: (after, limit) => db.auditPage(key, after, limit, requestId),
    rowsAt: (seqs) => db.auditRowsAt(key, seqs, requestId),
    record: (u) => db.recordAuditStatus(key, u, requestId),
  };
}

/** Pages of rows after `after`, up to `upTo`, 1,000 at a time, each in its own short read. */
async function* pages(
  access: ChainAccess,
  after: bigint,
  upTo: bigint,
): AsyncGenerator<AuditRow[]> {
  let cursor = after;
  while (cursor < upTo) {
    const want = upTo - cursor < BigInt(PAGE) ? Number(upTo - cursor) : PAGE;
    const rows = (await access.page(cursor, want)).filter((r) => r.seq <= upTo);
    if (rows.length === 0) return;
    yield rows;
    cursor = rows[rows.length - 1]?.seq ?? upTo;
  }
}

/**
 * Records a break, keeping the status rules: never back to ok, and
 * broken_at_seq only goes down (an earlier break stays the one reported).
 */
export async function recordBreak(
  access: ChainAccess,
  seq: bigint,
  reason: BreakReason,
): Promise<void> {
  const status = await access.status();
  if (status === null) return;
  const earlier =
    status.state === "broken" && status.brokenAtSeq !== null && status.brokenAtSeq <= seq;
  await access.record({
    verifiedSeq: status.verifiedSeq,
    state: "broken",
    brokenAtSeq: earlier ? (status.brokenAtSeq as bigint) : seq,
    brokenReason: earlier ? (status.brokenReason ?? reason) : reason,
  });
}

export type ChainResult =
  | { kind: "missing"; key: ChainKey }
  | {
      kind: "ok";
      key: ChainKey;
      reached: { seq: bigint; hash: Buffer };
      headSeq: bigint;
      state: "ok" | "broken";
      rows: number;
    }
  | {
      kind: "broken";
      key: ChainKey;
      seq: bigint;
      reason: BreakReason;
      head: { seq: bigint; hash: Buffer };
      rows: number;
    };

export interface CheckOptions {
  /** Where to start: an anchored point, or row 1. */
  from: { seq: bigint; hash: Buffer } | "start";
  /** At most this many rows; Infinity for a full pass. */
  budget: number;
  /** "all" (the runner) records progress too; "breaks" (the verifier) only breaks. */
  recordStatus: "all" | "breaks";
}

/**
 * Checks one chain from `from` up to its head, as read first, or the budget,
 * whichever comes first. Rows appended meanwhile are left for the next check.
 */
export async function checkChain(access: ChainAccess, opts: CheckOptions): Promise<ChainResult> {
  const status = await access.status();
  if (status === null) return { kind: "missing", key: access.key };
  const head = { seq: status.seq, hash: status.hash };

  const broke = async (seq: bigint, reason: BreakReason, rows: number): Promise<ChainResult> => {
    await recordBreak(access, seq, reason);
    return { kind: "broken", key: access.key, seq, reason, head, rows };
  };

  const fromSeq = opts.from === "start" ? 0n : opts.from.seq;
  let fromHash: Buffer | null;
  if (opts.from === "start") {
    fromHash = access.chainId === null ? ZERO_HASH : null;
  } else {
    // The anchored row must still be there with the anchored hash.
    if (fromSeq > head.seq) return broke(head.seq + 1n, "truncated", 0);
    const at = (await access.rowsAt([fromSeq])).get(fromSeq);
    if (at === undefined) return broke(fromSeq, "truncated", 0);
    if (!at.equals(opts.from.hash)) return broke(fromSeq, "anchor_mismatch", 0);
    fromHash = opts.from.hash;
  }

  const upTo =
    opts.budget === Infinity || head.seq - fromSeq <= BigInt(opts.budget)
      ? head.seq
      : fromSeq + BigInt(opts.budget);
  const result = await verifyRows(
    pages(access, fromSeq, upTo),
    access.chainId,
    { seq: fromSeq, hash: fromHash },
    upTo,
  );
  if (!result.ok) return broke(result.seq, result.reason, result.rows);
  if (result.lastSeq < upTo) return broke(result.lastSeq + 1n, "head_mismatch", result.rows);
  const reachedHash = result.lastHash ?? fromHash;
  if (reachedHash === null) return broke(fromSeq, "head_mismatch", result.rows);
  if (upTo === head.seq && !reachedHash.equals(head.hash)) {
    return broke(head.seq, "head_mismatch", result.rows);
  }

  if (opts.recordStatus === "all") {
    await access.record(
      status.state === "broken"
        ? {
            verifiedSeq: upTo,
            state: "broken",
            ...(status.brokenAtSeq === null ? {} : { brokenAtSeq: status.brokenAtSeq }),
            ...(status.brokenReason === null ? {} : { brokenReason: status.brokenReason }),
          }
        : { verifiedSeq: upTo, state: "ok" },
    );
  }
  return {
    kind: "ok",
    key: access.key,
    reached: { seq: upTo, hash: reachedHash },
    headSeq: head.seq,
    state: status.state,
    rows: result.rows,
  };
}

/**
 * The rolling sweep: re-verifies up to `budget` older rows, shared across
 * chains, least-swept first (the lowest swept fraction of the chain), ties by
 * chain key. Each chain continues from its position up to `heads`. When every
 * chain has reached its head, a new cycle starts every chain from row 1.
 * Breaks are recorded. Returns the new positions.
 */
export async function sweepChains(
  accesses: Map<ChainKey, ChainAccess>,
  positions: Map<ChainKey, bigint>,
  heads: Map<ChainKey, bigint>,
  budget: number,
): Promise<{
  positions: Map<ChainKey, bigint>;
  breaks: { key: ChainKey; seq: bigint; reason: BreakReason }[];
}> {
  const next = new Map(positions);
  const breaks: { key: ChainKey; seq: bigint; reason: BreakReason }[] = [];
  // Sweep in cycles: a chain that reaches its head waits there until every chain
  // has, then all start again from row 1. Wrapping one chain at once would put
  // a small chain first in every run and starve the others.
  const done = (k: ChainKey) => (next.get(k) ?? 0n) >= (heads.get(k) ?? 0n);
  if ([...heads.keys()].every(done)) for (const k of heads.keys()) next.set(k, 0n);
  const fraction = (k: ChainKey) => {
    const head = heads.get(k) ?? 0n;
    return head === 0n ? 1 : Number(next.get(k) ?? 0n) / Number(head);
  };
  const order = [...heads.keys()].sort(
    (a, b) => fraction(a) - fraction(b) || (a < b ? -1 : a > b ? 1 : 0),
  );
  let left = budget;
  for (const key of order) {
    if (left <= 0) break;
    const access = accesses.get(key);
    const head = heads.get(key) ?? 0n;
    if (access === undefined || head === 0n || done(key)) continue;
    const pos = next.get(key) ?? 0n;
    let fromHash: Buffer | null = access.chainId === null ? ZERO_HASH : null;
    if (pos > 0n) {
      const at = (await access.rowsAt([pos])).get(pos);
      if (at === undefined) {
        await recordBreak(access, pos, "seq_gap");
        breaks.push({ key, seq: pos, reason: "seq_gap" });
        next.set(key, head);
        continue;
      }
      fromHash = at;
    }
    const upTo = head - pos <= BigInt(left) ? head : pos + BigInt(left);
    const result = await verifyRows(
      pages(access, pos, upTo),
      access.chainId,
      { seq: pos, hash: fromHash },
      upTo,
    );
    left -= Math.max(result.rows, 1);
    if (!result.ok) {
      await recordBreak(access, result.seq, result.reason);
      breaks.push({ key, seq: result.seq, reason: result.reason });
      next.set(key, head); // recorded; the next cycle checks it again
      continue;
    }
    next.set(key, result.lastSeq);
  }
  return { positions: next, breaks };
}

export interface ChainSetProblem {
  chain: ChainKey;
  reason: "chain_missing" | "cross_anchor_missing";
}

/**
 * Checks 4 and 6 of §8: every tenant chain's row 1 links to the platform row
 * that opened it, every opened chain exists, and every tenant has an opening
 * row. A cross-anchor problem is recorded on the tenant's head; a chain that
 * is missing whole has no head and is only reported.
 */
export async function checkChainSet(db: Db, requestId: string): Promise<ChainSetProblem[]> {
  const problems: ChainSetProblem[] = [];
  for (const chain of await db.auditChains()) {
    const access = chainAccess(db, chain.tenantId, requestId);
    const status = await access.status();
    if (status === null) {
      problems.push({ chain: chain.tenantId, reason: "chain_missing" });
      continue;
    }
    const first = (await access.page(0n, 1))[0];
    const opened =
      chain.openedSeq === null
        ? undefined
        : (await db.platformAuditRowsAt([chain.openedSeq])).get(chain.openedSeq);
    if (
      first === undefined ||
      first.seq !== 1n ||
      opened === undefined ||
      !first.prevHash.equals(opened)
    ) {
      problems.push({ chain: chain.tenantId, reason: "cross_anchor_missing" });
      await recordBreak(access, 1n, "cross_anchor_missing");
    }
  }
  return problems;
}
