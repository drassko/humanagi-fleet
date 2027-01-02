/**
 * Presence (F-08 §8): what robot-link writes to app.robot_presence, and the
 * `robot.state` events it publishes with it. A write happens on stream ready,
 * on a StateSnapshot that changes a presence field, on the 30 s lease renewal
 * (no event), and on close. Failed writes are counted and dropped: presence is
 * rebuilt from the next snapshot (R9: the StateSnapshot is the authority).
 *
 * Presence v2 (F-10 Technical Plan §2) adds the verbs the robot supports (from
 * Hello) and allows, the error's reason and message, maintenance, charging,
 * the mission name and waypoint progress. Values are made valid before they are
 * written, so one odd report never loses a whole write: progress is clamped,
 * enum values v1 does not name are stored as null, and robot-written text is
 * cut to its byte limit on a UTF-8 character boundary.
 */
import {
  Activity,
  CommandEffect,
  CommandVerb,
  ErrorReason,
  LinkType,
  MissionResult,
  type CommandCapability,
  type StateSnapshot,
} from "@humanagi/proto";
import type {
  CoreDb,
  PresenceChange,
  RecordedName,
  RecordedState,
  SupportedCommand,
} from "@humanagi/db";
import {
  changedNames,
  DbError,
  RECORDED_FIELDS,
  recordStateChange,
  writePresence,
} from "@humanagi/db";
import type { LiveBus } from "@humanagi/shared/live";
import type { Logger } from "@humanagi/shared";
import type { Stats } from "./stats.js";

export interface PresenceTarget {
  connectionId: string;
  tenantId: string;
  robotId: string;
  siteId: string;
}

export interface PresenceSink {
  /** The stream is ready; `supported` is Hello's verbs (null when Hello named none we know). */
  connected(
    c: PresenceTarget,
    supported: readonly SupportedCommand[] | null,
    facts?: {
      features: readonly string[];
      signingKeyIds: readonly string[];
      agentKind?: "v1_agent" | "shim" | "simulator" | null;
    },
  ): void;
  snapshot(c: PresenceTarget, state: StateSnapshot): void;
  renew(c: PresenceTarget): void;
  disconnected(c: PresenceTarget): void;
  /** The robot moved to `c.siteId` while connected (F-08 §5). */
  moved(c: PresenceTarget, fromSiteId: string): void;
}

/** The lease: a robot counts as online until this long after its last renewal. */
export const LEASE_MS = 60_000;

const lower = (name: string, prefix: string): string | null =>
  name.startsWith(prefix) ? name.slice(prefix.length).toLowerCase() : null;

/** The lower-case v1 name of an enum value, or null for 0 and values v1 does not name. */
function enumName(e: Record<number, string>, value: number, prefix: string): string | null {
  if (value === 0) return null;
  const name = e[value];
  return name === undefined ? null : lower(name, prefix);
}

/** Byte limits of robot-written text (the presence v2 CHECKs). */
export const TEXT_LIMITS = { errorMessage: 512, maintenanceReason: 256, missionName: 128 } as const;

/** Cuts `text` to at most `maxBytes` of UTF-8 without splitting a character; "" becomes null. */
export function cutUtf8(text: string, maxBytes: number): string | null {
  if (text === "") return null;
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return text;
  let end = maxBytes;
  // Step back over continuation bytes (10xxxxxx) to the start of a character.
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8") || null;
}

/** Hello's supported verbs, sorted by verb; unknown verbs are dropped, the first of a repeat kept. */
export function supportedCommands(
  capabilities: readonly CommandCapability[],
): SupportedCommand[] | null {
  const byVerb = new Map<string, SupportedCommand>();
  for (const c of capabilities) {
    const verb = enumName(CommandVerb, c.verb, "COMMAND_VERB_");
    if (verb === null || byVerb.has(verb)) continue;
    byVerb.set(verb, { verb, effect: enumName(CommandEffect, c.effect, "COMMAND_EFFECT_") });
  }
  if (byVerb.size === 0) return null;
  return [...byVerb.values()].sort((a, b) => (a.verb < b.verb ? -1 : a.verb > b.verb ? 1 : 0));
}

function allowedCommands(verbs: readonly CommandVerb[]): string[] {
  const names = new Set<string>();
  for (const v of verbs) {
    const name = enumName(CommandVerb, v, "COMMAND_VERB_");
    if (name !== null) names.add(name);
  }
  return [...names].sort();
}

const NO_PROGRESS = { progressReached: null, progressTotal: null, progressUnit: null } as const;

/**
 * The progress counts and what they count (F-18b §7): mission steps when the
 * robot sends the step fields (today's agent behind the shim), else waypoints
 * when it reports any; a report of 0 of 0 is stored as no progress.
 */
function progressFields(s: StateSnapshot): {
  progressReached: number | null;
  progressTotal: number | null;
  progressUnit: "waypoint" | "step" | null;
} {
  if (s.progress === undefined) return NO_PROGRESS;
  if (s.progress.totalSteps !== undefined) {
    const steps = Math.max(0, Math.trunc(s.progress.totalSteps));
    if (steps === 0) return NO_PROGRESS;
    const done = Math.min(steps, Math.max(0, Math.trunc(s.progress.completedSteps ?? 0)));
    return { progressReached: done, progressTotal: steps, progressUnit: "step" };
  }
  const total = Math.max(0, Math.trunc(s.progress.totalWaypoints));
  if (total === 0) return NO_PROGRESS;
  const reached = Math.min(total, Math.max(0, Math.trunc(s.progress.reachedWaypoints)));
  return { progressReached: reached, progressTotal: total, progressUnit: "waypoint" };
}

/** The presence fields a StateSnapshot sets. */
export function snapshotFields(s: StateSnapshot): Omit<PresenceChange, "robotId" | "siteId"> {
  const activityName = Activity[s.activity];
  const resultName = MissionResult[s.missionResult];
  const activity =
    s.activity === Activity.ACTIVITY_UNSPECIFIED || activityName === undefined
      ? null
      : lower(activityName, "ACTIVITY_");
  const missionResult =
    s.missionResult === MissionResult.MISSION_RESULT_UNSPECIFIED || resultName === undefined
      ? null
      : lower(resultName, "MISSION_RESULT_");
  return {
    activity,
    paused: s.paused,
    runId: /^[0-9a-f-]{36}$/i.test(s.runId) ? s.runId.toLowerCase() : null,
    manualRun: s.manualRun,
    missionResult,
    errorId: s.error?.errorId ? s.error.errorId : null,
    batteryPercent:
      s.battery === undefined ? null : Math.max(0, Math.min(100, Math.round(s.battery.socPercent))),
    ...linkFields(s),
    allowedCommands: allowedCommands(s.allowedCommands),
    // The error fields are set and cleared together, with the error ID.
    ...(s.error?.errorId
      ? {
          errorReason: enumName(ErrorReason, s.error.reason, "ERROR_REASON_"),
          errorMessage: cutUtf8(s.error.message, TEXT_LIMITS.errorMessage),
          errorResetRequired: s.error.resetRequired,
        }
      : { errorReason: null, errorMessage: null, errorResetRequired: null }),
    maintenanceReason: s.maintenanceActive
      ? cutUtf8(s.maintenanceReason, TEXT_LIMITS.maintenanceReason)
      : null,
    charging: s.battery === undefined ? null : s.battery.charging,
    missionName:
      s.mission?.robotMission === undefined
        ? null
        : cutUtf8(s.mission.robotMission.name, TEXT_LIMITS.missionName),
    ...progressFields(s),
  };
}

/** The robot's link (F-08 §10): unset or unknown values are stored as unknown (null). */
function linkFields(s: StateSnapshot): { linkType: string | null; signalPercent: number | null } {
  const typeName = s.link === undefined ? undefined : LinkType[s.link.type];
  const linkType =
    s.link === undefined || s.link.type === LinkType.LINK_TYPE_UNSPECIFIED || typeName === undefined
      ? null
      : lower(typeName, "LINK_TYPE_");
  const signal = s.link?.signalPercent;
  return {
    linkType,
    signalPercent: signal === undefined ? null : Math.min(100, Math.max(0, Math.round(signal))),
  };
}

type Fields = ReturnType<typeof snapshotFields>;
const sameValue = (a: unknown, b: unknown): boolean =>
  Array.isArray(a) && Array.isArray(b)
    ? a.length === b.length && a.every((x, i) => x === b[i])
    : a === b;
/** Two snapshots' fields are the same; lists compare by value (they are built sorted). */
export const same = (a: Fields, b: Fields): boolean =>
  (Object.keys(b) as (keyof Fields)[]).every((k) => sameValue(a[k], b[k]));

/** Every recorded name, in Technical Plan §2 order: the `changed` of a gap row (F-45). */
const ALL_RECORDED = Object.keys(RECORDED_FIELDS) as RecordedName[];

export class DbPresence implements PresenceSink {
  private readonly last = new Map<string, Fields>();
  /** Each robot's latest write, which the next one waits for. */
  private readonly pending = new Map<string, Promise<void>>();
  /**
   * Each robot's comparison base (F-45 Technical Plan §4): the recorded state of
   * the last state-change row this process committed for it, or of the last
   * state found unchanged. Empty at start; deleted when a recordable write
   * fails, so the robot's next row is a gap row. Changed only inside the chain.
   */
  private readonly base = new Map<string, RecordedState>();

  constructor(
    private readonly core: CoreDb,
    private readonly bus: LiveBus,
    private readonly stats: Stats,
    private readonly log: Pick<Logger, "warn">,
    private readonly now: () => Date = () => new Date(),
  ) {}

  connected(
    c: PresenceTarget,
    supported: readonly SupportedCommand[] | null,
    facts?: {
      features: readonly string[];
      signingKeyIds: readonly string[];
      agentKind?: "v1_agent" | "shim" | "simulator" | null;
    },
  ): void {
    const at = this.now();
    this.last.delete(c.robotId);
    this.write(
      c,
      {
        connected: true,
        connectedAt: at,
        lastSeenAt: at,
        onlineUntil: new Date(at.getTime() + LEASE_MS),
        supportedCommands: supported,
        // F-18a: Hello's facts (the delivery feature and the signing keys held).
        features: facts?.features ?? [],
        signingKeyIds: facts?.signingKeyIds ?? [],
        // F-18b: the agent kind, copied to dispatched runs (rule 7 of the POI fold).
        agentKind: facts?.agentKind ?? null,
      },
      true,
    );
  }

  snapshot(c: PresenceTarget, state: StateSnapshot): void {
    const fields = snapshotFields(state);
    const before = this.last.get(c.robotId);
    if (before && same(before, fields)) return;
    this.last.set(c.robotId, fields);
    const errorSince =
      fields.errorId && fields.errorId !== before?.errorId ? this.now() : undefined;
    this.write(
      c,
      {
        ...fields,
        // A write from an open stream says the robot is connected (F-45 F45-D8).
        connected: true,
        ...(fields.errorId === null ? { errorSince: null } : {}),
        ...(errorSince ? { errorSince } : {}),
        stateChangedAt: this.now(),
      },
      true,
    );
  }

  renew(c: PresenceTarget): void {
    const at = this.now();
    this.write(
      c,
      { connected: true, lastSeenAt: at, onlineUntil: new Date(at.getTime() + LEASE_MS) },
      false,
    );
  }

  /**
   * Rewrites presence with the new site and publishes `robot.state` there, in
   * one transaction; the old site gets a best-effort `robot.state` too, so its
   * consoles reload and drop the robot.
   */
  moved(c: PresenceTarget, fromSiteId: string): void {
    this.write(c, { connected: true }, true);
    this.bus
      .publish({
        v: 1,
        type: "robot.state",
        tenantId: c.tenantId,
        siteId: fromSiteId,
        robotId: c.robotId,
        at: this.now().toISOString(),
      })
      .catch((err: unknown) =>
        this.log.warn(
          { event: "robot_link.presence.dropped", robot_id: c.robotId, tenant_id: c.tenantId, err },
          "robot.state for the old site not published",
        ),
      );
  }

  disconnected(c: PresenceTarget): void {
    this.last.delete(c.robotId);
    this.write(c, { connected: false, onlineUntil: null, lastSeenAt: this.now() }, true);
  }

  /** Resolves when every robot's pending writes have finished (the graceful stop, F-45). */
  async drain(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending.values()]);
  }

  /**
   * Writes one robot's changes in the order they happened: each write waits
   * for the robot's previous one, so an older snapshot never commits after a
   * newer one (F-10 build phase 6). A failed write forgets the last snapshot,
   * so the next one is written in full rather than skipped as unchanged.
   *
   * A write that publishes is a recordable write (F-45): after its presence
   * write commits, the robot's state is compared with its comparison base, and
   * a change row, or a gap row when there is no base, is inserted in a second
   * transaction. A history failure never undoes the presence write.
   */
  private write(
    c: PresenceTarget,
    change: Omit<PresenceChange, "robotId" | "siteId">,
    publish: boolean,
  ): void {
    const previous = this.pending.get(c.robotId) ?? Promise.resolve();
    const requestId = `robot-link:${c.connectionId}`;
    const step = async (): Promise<void> => {
      let state: RecordedState;
      try {
        state = await writePresence(
          this.core,
          c.tenantId,
          { robotId: c.robotId, siteId: c.siteId, ...change },
          { requestId, ...(publish ? { bus: this.bus } : {}) },
        );
      } catch (err) {
        this.last.delete(c.robotId);
        if (publish) this.base.delete(c.robotId);
        this.stats.inc("presence_dropped");
        this.log.warn(
          { event: "robot_link.presence.dropped", robot_id: c.robotId, tenant_id: c.tenantId, err },
          "presence write failed",
        );
        return;
      }
      this.stats.inc("presence_written");
      if (!publish) return;
      const base = this.base.get(c.robotId);
      const changed = base ? changedNames(base, state) : ALL_RECORDED;
      if (changed.length === 0) return;
      try {
        await recordStateChange(this.core, c.tenantId, c.robotId, state, {
          changed,
          gapBefore: base === undefined,
          requestId,
        });
      } catch (err) {
        this.base.delete(c.robotId);
        this.last.delete(c.robotId);
        this.stats.inc("history_dropped");
        this.log.warn(
          {
            event: "robot_link.history.dropped",
            robot_id: c.robotId,
            tenant_id: c.tenantId,
            code: err instanceof DbError ? err.code : undefined,
            err,
          },
          "state change not recorded",
        );
        return;
      }
      this.base.set(c.robotId, state);
      this.stats.inc("history_written");
      if (base === undefined) this.stats.inc("history_gap");
    };
    const next = previous.then(step);
    this.pending.set(c.robotId, next);
    // Drop the chain once it is idle, so the map holds only robots with writes in flight.
    void next.then(() => {
      if (this.pending.get(c.robotId) === next) this.pending.delete(c.robotId);
    });
  }
}
