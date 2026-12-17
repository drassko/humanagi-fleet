/**
 * Presence (F-08 §8): what robot-link writes to app.robot_presence, and the
 * `robot.state` events it publishes with it. A write happens on stream ready,
 * on a StateSnapshot that changes a presence field, on the 30 s lease renewal
 * (no event), and on close. Failed writes are counted and dropped: presence is
 * rebuilt from the next snapshot (R9: the StateSnapshot is the authority).
 */
import { Activity, LinkType, MissionResult, type StateSnapshot } from "@humanagi/proto";
import type { CoreDb, PresenceChange } from "@humanagi/db";
import { writePresence } from "@humanagi/db";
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
  connected(c: PresenceTarget): void;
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
const same = (a: Fields, b: Fields): boolean =>
  (Object.keys(b) as (keyof Fields)[]).every((k) => a[k] === b[k]);

export class DbPresence implements PresenceSink {
  private readonly last = new Map<string, Fields>();

  constructor(
    private readonly core: CoreDb,
    private readonly bus: LiveBus,
    private readonly stats: Stats,
    private readonly log: Pick<Logger, "warn">,
    private readonly now: () => Date = () => new Date(),
  ) {}

  connected(c: PresenceTarget): void {
    const at = this.now();
    this.last.delete(c.robotId);
    this.write(
      c,
      {
        connected: true,
        connectedAt: at,
        lastSeenAt: at,
        onlineUntil: new Date(at.getTime() + LEASE_MS),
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
        ...(fields.errorId === null ? { errorSince: null } : {}),
        ...(errorSince ? { errorSince } : {}),
      },
      true,
    );
  }

  renew(c: PresenceTarget): void {
    const at = this.now();
    this.write(c, { lastSeenAt: at, onlineUntil: new Date(at.getTime() + LEASE_MS) }, false);
  }

  /**
   * Rewrites presence with the new site and publishes `robot.state` there, in
   * one transaction; the old site gets a best-effort `robot.state` too, so its
   * consoles reload and drop the robot.
   */
  moved(c: PresenceTarget, fromSiteId: string): void {
    this.write(c, {}, true);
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

  private write(
    c: PresenceTarget,
    change: Omit<PresenceChange, "robotId" | "siteId">,
    publish: boolean,
  ): void {
    writePresence(
      this.core,
      c.tenantId,
      { robotId: c.robotId, siteId: c.siteId, ...change },
      { requestId: `robot-link:${c.connectionId}`, ...(publish ? { bus: this.bus } : {}) },
    ).then(
      () => this.stats.inc("presence_written"),
      (err: unknown) => {
        this.stats.inc("presence_dropped");
        this.log.warn(
          { event: "robot_link.presence.dropped", robot_id: c.robotId, tenant_id: c.tenantId, err },
          "presence write failed",
        );
      },
    );
  }
}
