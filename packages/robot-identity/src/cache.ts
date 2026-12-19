/**
 * The certificate cache (F-08 §5, Goal 2, ADR-0045): a service's copy of the
 * certificate list, with each robot's site. Moved here from robot-link by F-12
 * (ADR-0043 note), so ingest uses the same code; ingest sets the ceiling to the
 * stale limit (fails closed, ADR-0045 note).
 *
 * - Reloads every 30 s, retries 5 s after a failed load, and reloads early
 *   (debounced) on `robot.certificate.changed`.
 * - After each successful load, every connection is re-checked, so one whose
 *   certificate stopped being current is closed.
 * - Stale (no successful load for over 60 s): only fingerprints connected at
 *   some time since the last successful load may (re)connect; after 15 minutes
 *   of staleness nothing may.
 * - Fail closed: login, permission and missing-object errors refuse everything
 *   at once. Every other failure is an outage.
 * - Cold start: empty, refusing everything until the first load succeeds.
 *
 * The loader and the clock are injected; the cache keeps nothing on disk.
 */
import type { Logger } from "@humanagi/shared";

export type CacheState = "empty" | "fresh" | "stale" | "failed";
export type Refusal = "not_current" | "cache_empty" | "cache_failed" | "cache_stale";

export interface CertificateRow {
  tenantId: string;
  robotId: string;
  siteId: string;
  fingerprintSha256: Buffer;
  notAfter: Date;
}

export interface CacheEntry {
  fingerprint: string;
  notAfter: Date;
  siteId: string;
}

/** The connections the cache re-checks, and their fingerprints. */
export interface CacheListener {
  revalidate(reason: "loaded" | "failed" | "stale"): void;
  connectedFingerprints(): Iterable<string>;
}

export interface CacheOptions {
  load: () => Promise<CertificateRow[]>;
  log: Pick<Logger, "info" | "warn" | "error">;
  now?: () => number;
  reloadMs?: number;
  retryMs?: number;
  staleMs?: number;
  ceilingMs?: number;
  debounceMs?: number;
  /** How often staleness is checked and logged; default 1 s. */
  tickMs?: number;
  /** The prefix of the cache's log events; default `robot_link` (F-12: `ingest`). */
  eventPrefix?: string;
}

const FAIL_CLOSED = new Set(["42501", "42883", "42P01"]);

/** Login (class 28), database (class 3D), permission or missing-object errors fail closed. */
export function failsClosed(code: string | undefined): boolean {
  if (code === undefined) return false;
  return code.startsWith("28") || code.startsWith("3D") || FAIL_CLOSED.has(code);
}

const key = (tenantId: string, robotId: string): string => `${tenantId}/${robotId}`;

export class CertificateCache {
  private entries = new Map<string, CacheEntry>();
  private lastLoad: number | undefined;
  private failedClosed = false;
  private reconnectSet = new Set<string>();
  private listener: CacheListener | undefined;
  private reloadTimer: NodeJS.Timeout | undefined;
  private debounceTimer: NodeJS.Timeout | undefined;
  private tickTimer: NodeJS.Timeout | undefined;
  private loading: Promise<void> | undefined;
  private lastStaleLog: number | undefined;
  private stopped = false;
  private readonly now: () => number;
  private readonly reloadMs: number;
  private readonly retryMs: number;
  private readonly staleMs: number;
  private readonly ceilingMs: number;
  private readonly debounceMs: number;
  private readonly prefix: string;

  constructor(private readonly opts: CacheOptions) {
    this.now = opts.now ?? Date.now;
    this.reloadMs = opts.reloadMs ?? 30_000;
    this.retryMs = opts.retryMs ?? 5_000;
    this.staleMs = opts.staleMs ?? 60_000;
    this.ceilingMs = opts.ceilingMs ?? 15 * 60_000;
    this.debounceMs = opts.debounceMs ?? 200;
    this.prefix = opts.eventPrefix ?? "robot_link";
  }

  setListener(listener: CacheListener): void {
    this.listener = listener;
  }

  /** The first load (never throws), then the reload and staleness timers. */
  async start(): Promise<void> {
    await this.reload();
    this.tickTimer = setInterval(() => this.tick(), this.opts.tickMs ?? 1_000);
    this.tickTimer.unref();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.reloadTimer);
    clearTimeout(this.debounceTimer);
    clearInterval(this.tickTimer);
  }

  /** A reload soon, for `robot.certificate.changed` (debounced). */
  reloadSoon(): void {
    if (this.stopped) return;
    clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => void this.reload(), this.debounceMs);
    this.debounceTimer.unref();
  }

  state(): CacheState {
    if (this.failedClosed) return "failed";
    if (this.lastLoad === undefined) return "empty";
    return this.now() - this.lastLoad > this.staleMs ? "stale" : "fresh";
  }

  /** Milliseconds since the last successful load; undefined before the first. */
  ageMs(): number | undefined {
    return this.lastLoad === undefined ? undefined : this.now() - this.lastLoad;
  }

  entry(tenantId: string, robotId: string): CacheEntry | undefined {
    return this.entries.get(key(tenantId, robotId));
  }

  /**
   * Why a robot with this fingerprint may not be connected now, or undefined
   * if it may. Used both when a stream opens and when connections are re-checked.
   */
  check(tenantId: string, robotId: string, fingerprint: string): Refusal | undefined {
    const state = this.state();
    if (state === "failed") return "cache_failed";
    if (state === "empty") return "cache_empty";
    const e = this.entries.get(key(tenantId, robotId));
    if (!e || e.fingerprint !== fingerprint || e.notAfter.getTime() <= this.now()) {
      return "not_current";
    }
    if (state === "stale") {
      const age = this.ageMs() ?? 0;
      if (age > this.ceilingMs || !this.reconnectSet.has(fingerprint)) return "cache_stale";
    }
    return undefined;
  }

  /** Records a connected fingerprint in the reconnect set (Goal 2, limit 1). */
  noteConnected(fingerprint: string): void {
    this.reconnectSet.add(fingerprint);
  }

  private reload(): Promise<void> {
    if (this.loading) return this.loading;
    this.loading = this.loadOnce().finally(() => {
      this.loading = undefined;
    });
    return this.loading;
  }

  private async loadOnce(): Promise<void> {
    clearTimeout(this.reloadTimer);
    let next = this.reloadMs;
    try {
      const rows = await this.opts.load();
      const entries = new Map<string, CacheEntry>();
      for (const r of rows) {
        entries.set(key(r.tenantId, r.robotId), {
          fingerprint: r.fingerprintSha256.toString("hex"),
          notAfter: r.notAfter,
          siteId: r.siteId,
        });
      }
      this.entries = entries;
      this.lastLoad = this.now();
      this.lastStaleLog = undefined;
      const wasFailed = this.failedClosed;
      this.failedClosed = false;
      this.reconnectSet = new Set(this.listener?.connectedFingerprints() ?? []);
      this.opts.log.info(
        { event: `${this.prefix}.cache.loaded`, robots: entries.size, recovered: wasFailed },
        "certificate list loaded",
      );
      this.listener?.revalidate("loaded");
    } catch (err) {
      next = this.retryMs;
      const code = (err as { code?: unknown } | null)?.code;
      const sqlstate = typeof code === "string" ? code : undefined;
      if (failsClosed(sqlstate)) {
        this.failedClosed = true;
        this.opts.log.error(
          { event: `${this.prefix}.cache.failed`, code: sqlstate, closed: true, err },
          "certificate list refused: closing every connection",
        );
        this.listener?.revalidate("failed");
      } else {
        this.opts.log.warn(
          { event: `${this.prefix}.cache.failed`, code: sqlstate, closed: false, err },
          "certificate list could not be loaded",
        );
      }
    }
    if (!this.stopped) {
      this.reloadTimer = setTimeout(() => void this.reload(), next);
      this.reloadTimer.unref();
    }
  }

  /** Logs staleness (once, then every minute) and re-checks connections while stale. */
  tick(): void {
    if (this.state() !== "stale") return;
    const now = this.now();
    if (this.lastStaleLog === undefined || now - this.lastStaleLog >= 60_000) {
      this.lastStaleLog = now;
      this.opts.log.error(
        { event: `${this.prefix}.cache.stale`, age_ms: this.ageMs() },
        "certificate list is stale: only robots connected since the last load may reconnect",
      );
    }
    this.listener?.revalidate("stale");
  }
}
