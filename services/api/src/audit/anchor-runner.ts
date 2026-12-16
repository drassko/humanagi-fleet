/**
 * The anchor runner (F-05, Technical Plan §7). Every interval, one process at
 * a time (an advisory lock), it checks the rows added since the last anchor,
 * sweeps a slice of older rows, and records each chain's head in a structured
 * log line and in an anchor file the operator copies off the host.
 */
import { randomUUID } from "node:crypto";
import type { Logger } from "@humanagi/shared";
import type { Db } from "../db/index.js";
import {
  appendAnchor,
  entriesOf,
  PLATFORM,
  readLastAnchor,
  type AnchorEntry,
  type AnchorLine,
  type ChainKey,
} from "./anchors.js";
import { chainAccess, checkChain, sweepChains, type ChainAccess } from "./chains.js";
import { DEFAULT_LOCK_KEY } from "./verify.js";

export type RunOutcome = "ok" | "partial" | "failed" | "skipped";

export interface RunnerOptions {
  db: Db;
  logger: Pick<Logger, "info" | "warn" | "error">;
  intervalS: number;
  dir: string;
  lockKey?: string;
  /** New rows verified per run, across all chains. */
  newRowBudget?: number;
  /** Older rows re-verified per run by the sweep, across all chains. */
  sweepBudget?: number;
}

export interface AnchorRunner {
  stop(timeoutMs?: number): Promise<void>;
  /** One run now (tests). */
  runOnce(): Promise<RunOutcome>;
}

export function startAnchorRunner(options: RunnerOptions, schedule = true): AnchorRunner {
  const { db, logger, dir } = options;
  const lockKey = options.lockKey ?? DEFAULT_LOCK_KEY;
  const newRowBudget = options.newRowBudget ?? 200_000;
  const sweepBudget = options.sweepBudget ?? 50_000;
  let running: Promise<RunOutcome> | undefined;
  let stopped = false;

  /**
   * The last successful run's time, for a run that never read the anchor file
   * under the lock (skipped, or failed first): every summary line carries it
   * (F-05 §6). Read-only, so reading beside a runner that holds the lock is
   * safe; a torn last line is skipped by readLastAnchor. Null when unreadable.
   */
  async function lastSuccessOutsideLock(): Promise<string | null> {
    try {
      return (await readLastAnchor(dir))?.line.last_success_at ?? null;
    } catch {
      return null;
    }
  }

  async function run(): Promise<RunOutcome> {
    const started = Date.now();
    const at = new Date();
    const requestId = `audit-runner:${randomUUID()}`;
    let lastSuccessAt: string | undefined;
    try {
      const result = await db.withExclusiveRun(lockKey, async () => {
        const previous = await readLastAnchor(dir);
        if (previous !== null && previous.skipped > 0) {
          logger.warn(
            { event: "audit.anchor.torn", file: previous.file, skipped: previous.skipped },
            "unparseable anchor lines at the end of the file; using the last valid line",
          );
        }
        lastSuccessAt = previous?.line.last_success_at;
        const before =
          previous === null ? new Map<ChainKey, AnchorEntry>() : entriesOf(previous.line);

        const chains = await db.auditChains();
        const keys = [PLATFORM, ...chains.map((c) => c.tenantId)];
        const accesses = new Map<ChainKey, ChainAccess>(
          keys.map((k) => [k, chainAccess(db, k, requestId)]),
        );
        // The new-row budget starts after the last chain the previous run reached.
        const resume = previous?.line.next;
        const start = resume === undefined ? 0 : keys.indexOf(resume) + 1;
        const order = [...keys.slice(start), ...keys.slice(0, start)];

        const entries = new Map<ChainKey, AnchorEntry>();
        let budget = newRowBudget;
        let partial = false;
        let reachedLast: ChainKey | undefined;
        let rows = 0;
        for (const key of order) {
          const prev = before.get(key);
          if (budget <= 0) {
            if (prev !== undefined) entries.set(key, prev); // not reached this run
            continue;
          }
          try {
            const result = await checkChain(accesses.get(key) as ChainAccess, {
              from:
                prev === undefined
                  ? "start"
                  : { seq: BigInt(prev.seq), hash: Buffer.from(prev.hash, "hex") },
              budget,
              recordStatus: "all",
            });
            reachedLast = key;
            if (result.kind === "missing") {
              const opened = chains.find((c) => c.tenantId === key)?.openedSeq;
              logger.error(
                {
                  event: "audit.chain.missing",
                  chain: key,
                  opened_seq: opened?.toString() ?? null,
                },
                "audit chain missing",
              );
              partial = true;
              continue;
            }
            rows += result.rows;
            budget -= result.rows;
            const swept = prev?.swept ?? "0";
            if (result.kind === "broken") {
              logger.error(
                {
                  event: "audit.chain.broken",
                  chain: key,
                  seq: result.seq.toString(),
                  reason: result.reason,
                },
                "audit chain broken",
              );
              entries.set(key, {
                seq: result.head.seq.toString(),
                hash: result.head.hash.toString("hex"),
                state: "broken",
                swept,
              });
            } else {
              entries.set(key, {
                seq: result.reached.seq.toString(),
                hash: result.reached.hash.toString("hex"),
                state: result.state,
                swept,
              });
            }
          } catch (err) {
            logger.error(
              { event: "audit.chain.check_failed", chain: key, err },
              "audit chain check failed",
            );
            partial = true;
            if (prev !== undefined) entries.set(key, prev);
          }
        }

        // The rolling sweep over older rows, up to each chain's anchored position.
        const positions = new Map([...entries].map(([k, e]) => [k, BigInt(e.swept)]));
        const heads = new Map([...entries].map(([k, e]) => [k, BigInt(e.seq)]));
        try {
          const swept = await sweepChains(accesses, positions, heads, sweepBudget);
          for (const [k, pos] of swept.positions) {
            const e = entries.get(k);
            if (e !== undefined) e.swept = pos.toString();
          }
          for (const b of swept.breaks) {
            const e = entries.get(b.key);
            if (e !== undefined) e.state = "broken";
            logger.error(
              {
                event: "audit.chain.broken",
                chain: b.key,
                seq: b.seq.toString(),
                reason: b.reason,
                found_by: "sweep",
              },
              "audit chain broken",
            );
          }
        } catch (err) {
          logger.error({ event: "audit.sweep.failed", err }, "audit sweep failed");
          partial = true;
        }

        const platform = entries.get(PLATFORM);
        if (platform === undefined) throw new Error("The platform chain could not be checked");
        const outcome: RunOutcome = partial ? "partial" : "ok";
        if (outcome === "ok") lastSuccessAt = at.toISOString();
        const line: AnchorLine = {
          at: at.toISOString(),
          platform,
          tenants: [...entries]
            .filter(([k]) => k !== PLATFORM)
            .sort(([a], [b]) => (a < b ? -1 : 1))
            .map(([tenant_id, e]) => ({ tenant_id, ...e })),
          ...(reachedLast === undefined ? {} : { next: reachedLast }),
          ...(lastSuccessAt === undefined ? {} : { last_success_at: lastSuccessAt }),
        };
        await appendAnchor(dir, line, at);
        for (const [chain, e] of entries) {
          logger.info(
            { event: "audit.anchor", chain, seq: e.seq, hash: e.hash, state: e.state },
            "audit anchor",
          );
        }
        logger.info(
          {
            event: "audit.anchor.run",
            outcome,
            chains: entries.size,
            rows_verified: rows,
            duration_ms: Date.now() - started,
            last_success_at: lastSuccessAt ?? null,
          },
          "audit anchor run",
        );
        return outcome;
      });
      if (result === null) {
        logger.info(
          {
            event: "audit.anchor.run",
            outcome: "skipped",
            reason: "lock held by another runner or the verifier",
            last_success_at: lastSuccessAt ?? (await lastSuccessOutsideLock()),
          },
          "audit anchor run skipped",
        );
        return "skipped";
      }
      return result;
    } catch (err) {
      logger.error(
        {
          event: "audit.anchor.run",
          outcome: "failed",
          err,
          duration_ms: Date.now() - started,
          last_success_at: lastSuccessAt ?? (await lastSuccessOutsideLock()),
        },
        "audit anchor run failed",
      );
      return "failed";
    }
  }

  function runOnce(): Promise<RunOutcome> {
    if (running !== undefined) return running;
    running = run().finally(() => {
      running = undefined;
    });
    return running;
  }

  const timer = schedule
    ? setInterval(() => {
        if (!stopped && running === undefined) void runOnce();
      }, options.intervalS * 1000)
    : undefined;
  timer?.unref();

  async function stop(timeoutMs = 5_000): Promise<void> {
    stopped = true;
    if (timer !== undefined) clearInterval(timer);
    const current = running;
    if (current === undefined) return;
    await Promise.race([current, new Promise((resolve) => setTimeout(resolve, timeoutMs).unref())]);
  }

  return { stop, runOnce };
}
