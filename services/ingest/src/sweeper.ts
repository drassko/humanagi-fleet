/**
 * The sweeper (F-12 §6): every INGEST_SWEEP_INTERVAL_S, on a dedicated
 * database connection, through ingest's definer functions:
 *
 * 1. uploads idle for INGEST_STAGING_IDLE_S are reset, then their staging
 *    objects deleted (the robot still holds the bytes);
 * 2. orphan staging: for each tenant, its staging folders are listed first and
 *    the uploads in progress read second, so an upload created between the
 *    two reads is never touched; a folder with no such upload is deleted only
 *    when its newest object is older than INGEST_ORPHAN_GRACE_S;
 * 3. final objects of captures in runs abandoned since the last pass are
 *    deleted by key (24 h back after a restart).
 */
import type { Logger } from "@humanagi/shared";
import { stagingPrefix } from "@humanagi/db";
import type { Stats } from "./stats.js";
import type { Storage } from "./storage.js";

/** The definer functions the sweeper calls (packages/db/src/ingest.ts), bound to a connection. */
export interface SweepDb {
  sweepStale(idleSeconds: number): Promise<{ tenantId: string; uploadId: string }[]>;
  receivingUploads(): Promise<{ tenantId: string; uploadId: string | null }[]>;
  abandonedCaptures(since: Date): Promise<{ tenantId: string; objectKey: string }[]>;
}

export interface SweeperOptions {
  db: SweepDb;
  storage: Storage;
  stats: Stats;
  log: Pick<Logger, "info" | "warn" | "debug">;
  intervalS: number;
  idleS: number;
  graceS: number;
  now?: () => number;
}

export interface SweepResult {
  reset: number;
  orphans: number;
  abandoned: number;
  /** Staging folders (uploads with staged chunks) left after the pass. */
  staging: number;
}

export class Sweeper {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<SweepResult | undefined> | undefined;
  private since: Date;
  private lastStaging: number | null = null;
  private readonly now: () => number;

  constructor(private readonly opts: SweeperOptions) {
    this.now = opts.now ?? Date.now;
    this.since = new Date(this.now() - 24 * 3600 * 1000);
  }

  start(): void {
    this.timer = setInterval(() => void this.pass(), this.opts.intervalS * 1000);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  /** Staging folders after the last pass that completed; null before the first (the `ingest.stats` line). */
  stagingFolders(): number | null {
    return this.lastStaging;
  }

  /** One pass; a pass already running is joined, not repeated. Never throws. */
  pass(): Promise<SweepResult | undefined> {
    this.running ??= this.once().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async once(): Promise<SweepResult | undefined> {
    const { db, storage, log } = this.opts;
    const started = new Date(this.now());
    try {
      // 1. Idle uploads: reset in the database first, then their objects.
      const stale = await db.sweepStale(this.opts.idleS);
      for (const u of stale) await storage.deletePrefix(stagingPrefix(u.tenantId, u.uploadId));

      // 2. Orphan staging folders: list first, then read the uploads in progress.
      const tenants = new Set((await db.receivingUploads()).map((r) => r.tenantId));
      const listed = new Map<string, { uploadId: string; newest: Date }[]>();
      for (const t of tenants) listed.set(t, await storage.stagingFolders(t));
      const receiving = new Set(
        (await db.receivingUploads()).flatMap((r) => (r.uploadId ? [r.uploadId] : [])),
      );
      const cutoff = this.now() - this.opts.graceS * 1000;
      let orphans = 0;
      let staging = 0;
      for (const [tenantId, folders] of listed) {
        staging += folders.length;
        for (const f of folders) {
          if (receiving.has(f.uploadId) || f.newest.getTime() > cutoff) continue;
          await storage.deletePrefix(stagingPrefix(tenantId, f.uploadId));
          orphans += 1;
        }
      }

      // 3. Captures of abandoned runs that will never be verified.
      const abandoned = await db.abandonedCaptures(this.since);
      for (const a of abandoned) await storage.deleteObject(a.objectKey);
      this.since = started;

      const result = {
        reset: stale.length,
        orphans,
        abandoned: abandoned.length,
        staging: staging - orphans,
      };
      this.lastStaging = result.staging;
      this.opts.stats.inc("sweep_reset", result.reset);
      this.opts.stats.inc("sweep_orphans", result.orphans);
      this.opts.stats.inc("sweep_abandoned", result.abandoned);
      // An empty pass is routine (every 2 s in dev): logged at debug only.
      const level = result.reset + result.orphans + result.abandoned > 0 ? "info" : "debug";
      log[level]({ event: "ingest.sweep", ...result }, "sweep done");
      return result;
    } catch (err) {
      log.warn({ event: "ingest.sweep_failed", err }, "sweep failed; the next pass retries");
      return undefined;
    }
  }
}
