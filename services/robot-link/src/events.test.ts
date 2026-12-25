// Synthetic events (CLAUDE.md §5.2): protocol messages only, no physical data.
import { describe, expect, it } from "vitest";
import { EventType, type Event } from "@humanagi/proto";
import { DbError, type CoreDb } from "@humanagi/db";
import { DbEvents, eventRow, eventTypeName, OLD_AGE_MS } from "./events.js";
import type { PresenceTarget } from "./presence.js";
import { Stats } from "./stats.js";

const TARGET: PresenceTarget = {
  connectionId: "c1",
  tenantId: "7e000000-0000-4000-8000-000000000001",
  robotId: "0b000000-0000-4000-8000-000000000001",
  siteId: "51000000-0000-4000-8000-000000000001",
};
const OTHER: PresenceTarget = { ...TARGET, robotId: "0b000000-0000-4000-8000-000000000002" };
const AT = new Date("2026-12-25T10:00:00.000Z");

let ids = 0;
const event = (over: Partial<Event> = {}): Event => ({
  eventId: `9e000000-0000-4000-8000-${String(++ids).padStart(12, "0")}`,
  type: EventType.EVENT_TYPE_WAYPOINT_REACHED,
  runId: "run-1",
  nodeId: 3,
  nodeName: "node 3",
  captureId: "",
  reason: "",
  ageMs: 0,
  fromPreviousBoot: false,
  ...over,
});

/** The parameters of one insert, by column (EVENT_SQL's order). */
interface Insert {
  robotId: unknown;
  time: Date;
  eventId: unknown;
  type: unknown;
  runId: unknown;
  nodeId: unknown;
  nodeName: unknown;
  captureId: unknown;
  reason: unknown;
  gapBefore: unknown;
}

type Answer = "inserted" | "duplicate" | Error | Promise<"inserted" | "duplicate">;

/** A fake core: each insert takes the next answer (default "inserted"). */
function fakeCore(answers: Answer[] = []) {
  const inserts: Insert[] = [];
  const core = {
    tx: async <T>(_ctx: unknown, fn: (q: unknown) => Promise<T>) =>
      fn({
        query: async (sql: string, p: unknown[] = []) => {
          if (!sql.startsWith("INSERT INTO app.robot_events")) return [];
          inserts.push({
            robotId: p[1],
            time: p[3] as Date,
            eventId: p[7],
            type: p[8],
            runId: p[9],
            nodeId: p[10],
            nodeName: p[11],
            captureId: p[12],
            reason: p[13],
            gapBefore: p[14],
          });
          const answer = await (answers.shift() ?? "inserted");
          if (answer instanceof Error) throw answer;
          return answer === "inserted" ? [{}] : [];
        },
      }),
  } as unknown as CoreDb;
  return { core, inserts };
}

interface Line {
  level: "info" | "warn";
  obj: Record<string, unknown>;
}
function setup(answers: Answer[] = []) {
  const { core, inserts } = fakeCore(answers);
  const stats = new Stats();
  const lines: Line[] = [];
  const log = {
    info: (obj: Record<string, unknown>) => lines.push({ level: "info", obj }),
    warn: (obj: Record<string, unknown>) => lines.push({ level: "warn", obj }),
  };
  const events = new DbEvents(core, stats, log as never);
  return { events, inserts, stats, lines };
}

describe("eventTypeName", () => {
  it("names known types without the prefix, 0 as unspecified, others as unrecognized", () => {
    expect(eventTypeName(EventType.EVENT_TYPE_WAYPOINT_REACHED)).toBe("waypoint_reached");
    expect(eventTypeName(EventType.EVENT_TYPE_UNSPECIFIED)).toBe("unspecified");
    expect(eventTypeName(9 as EventType)).toBe("unrecognized");
  });
});

describe("eventRow", () => {
  it("dates an event by receive time minus age, a previous-boot event by receive time", () => {
    expect(eventRow(TARGET, event({ ageMs: 1_500 }), AT, 1n)?.time).toEqual(
      new Date(AT.getTime() - 1_500),
    );
    expect(eventRow(TARGET, event({ ageMs: 1_500, fromPreviousBoot: true }), AT, 1n)?.time).toEqual(
      AT,
    );
  });

  it("fills every field from the event and the target", () => {
    const e = event({ type: EventType.EVENT_TYPE_WAYPOINT_SKIPPED, reason: "blocked" });
    expect(eventRow(TARGET, e, AT, 5n)).toEqual({
      robotId: TARGET.robotId,
      siteId: TARGET.siteId,
      time: AT,
      receivedAt: AT,
      receivedSeq: 5n,
      fromPreviousBoot: false,
      eventId: e.eventId,
      type: "waypoint_skipped",
      runId: "run-1",
      nodeId: 3,
      nodeName: "node 3",
      captureId: null,
      reason: "blocked",
    });
  });

  it("stores node -1 and empty text as null, node 0 as 0", () => {
    const none = eventRow(TARGET, event({ nodeId: -1, nodeName: "", runId: "" }), AT, 1n);
    expect(none).toMatchObject({ nodeId: null, nodeName: null, runId: null, captureId: null });
    expect(eventRow(TARGET, event({ nodeId: 0 }), AT, 1n)?.nodeId).toBe(0);
  });

  it("cuts over-long text on a character boundary, and accepts a 64-byte event_id", () => {
    const reason = "x".repeat(255) + "é" + "y".repeat(44); // é straddles byte 256
    const row = eventRow(
      TARGET,
      event({
        eventId: "e".repeat(64),
        reason,
        nodeName: "n".repeat(300),
        runId: "r".repeat(70),
        captureId: "c".repeat(70),
      }),
      AT,
      1n,
    );
    expect(row?.reason).toBe("x".repeat(255));
    expect(row?.nodeName).toBe("n".repeat(256));
    expect(row?.runId).toBe("r".repeat(64));
    expect(row?.captureId).toBe("c".repeat(64));
    expect(row?.eventId).toBe("e".repeat(64));
  });

  it("refuses an empty or over-long event_id", () => {
    expect(eventRow(TARGET, event({ eventId: "" }), AT, 1n)).toBeNull();
    expect(eventRow(TARGET, event({ eventId: "e".repeat(65) }), AT, 1n)).toBeNull();
  });
});

describe("DbEvents", () => {
  it("marks the first stored event after start as a gap, the next not", async () => {
    const { events, inserts, stats } = setup();
    events.received(TARGET, event(), AT, 1n);
    events.received(TARGET, event(), AT, 2n);
    await events.drain();
    expect(inserts.map((i) => i.gapBefore)).toEqual([true, false]);
    expect(stats.get("events_written")).toBe(2);
    expect(stats.get("events_gap")).toBe(1);
  });

  it("drops an invalid event_id, counts it, and marks the next stored event as a gap", async () => {
    const { events, inserts, stats, lines } = setup();
    events.received(TARGET, event(), AT, 1n);
    events.received(TARGET, event({ eventId: "" }), AT, 2n);
    events.received(TARGET, event({ eventId: "e".repeat(65) }), AT, 3n);
    events.received(TARGET, event(), AT, 4n);
    await events.drain();
    expect(inserts.map((i) => i.gapBefore)).toEqual([true, true]);
    expect(stats.get("events_invalid")).toBe(2);
    expect(lines.filter((l) => l.obj["event"] === "robot_link.event.invalid")).toHaveLength(2);
  });

  it("marks the next stored event as a gap after a failed write, and logs no err or robot text", async () => {
    const failure = Object.assign(new Error("detail: (reason)=(secret robot text)"), {
      code: "23514",
    });
    const { events, inserts, stats, lines } = setup([
      "inserted",
      new DbError(failure.message, { cause: failure }),
    ]);
    events.received(TARGET, event(), AT, 1n);
    events.received(TARGET, event({ reason: "secret robot text" }), AT, 2n);
    events.received(TARGET, event(), AT, 3n);
    await events.drain();
    expect(inserts.map((i) => i.gapBefore)).toEqual([true, false, true]);
    expect(stats.get("events_dropped")).toBe(1);
    const dropped = lines.find((l) => l.obj["event"] === "robot_link.event.dropped")?.obj;
    expect(dropped).toMatchObject({ code: "23514", type: "waypoint_reached" });
    expect(dropped).not.toHaveProperty("err");
    expect(JSON.stringify(dropped)).not.toContain("secret robot text");
  });

  it("counts a copy and leaves a gap due: a copy does not clear it", async () => {
    const { events, inserts, stats } = setup(["duplicate", "inserted"]);
    events.received(TARGET, event(), AT, 1n);
    events.received(TARGET, event(), AT, 2n);
    await events.drain();
    expect(inserts.map((i) => i.gapBefore)).toEqual([true, true]);
    expect(stats.get("events_duplicate")).toBe(1);
    expect(stats.get("events_gap")).toBe(1);
  });

  it("stores unknown types as unrecognized and logs each robot and type once", async () => {
    const { events, inserts, lines } = setup();
    events.received(TARGET, event({ type: 9 as EventType }), AT, 1n);
    events.received(TARGET, event({ type: 9 as EventType }), AT, 2n);
    await events.drain();
    expect(inserts.map((i) => i.type)).toEqual(["unrecognized", "unrecognized"]);
    const logged = lines.filter((l) => l.obj["event"] === "robot_link.event.unrecognized");
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ level: "info", obj: { type_number: 9 } });
  });

  it("logs an age over 7 days as old and still writes it; 3 days is not logged", async () => {
    const { events, inserts, lines } = setup();
    events.received(TARGET, event({ ageMs: OLD_AGE_MS + 1 }), AT, 1n);
    events.received(TARGET, event({ ageMs: 3 * 24 * 3600 * 1000 }), AT, 2n);
    await events.drain();
    expect(inserts).toHaveLength(2);
    expect(lines.filter((l) => l.obj["event"] === "robot_link.event.old")).toHaveLength(1);
  });

  it("writes one robot's events in order, and doesn't hold another robot's", async () => {
    let release: (v: "inserted") => void = () => undefined;
    const held = new Promise<"inserted">((r) => (release = r));
    const { events, inserts } = setup([held]);
    const first = event();
    const second = event();
    const other = event();
    events.received(TARGET, first, AT, 1n);
    events.received(TARGET, second, AT, 2n);
    events.received(OTHER, other, AT, 1n);
    await new Promise((r) => setTimeout(r, 10));
    expect(inserts.map((i) => i.eventId)).toEqual([first.eventId, other.eventId]);
    release("inserted");
    await events.drain();
    expect(inserts.map((i) => i.eventId)).toEqual([first.eventId, other.eventId, second.eventId]);
  });

  it("drain resolves only after a held write finishes", async () => {
    let release: (v: "inserted") => void = () => undefined;
    const held = new Promise<"inserted">((r) => (release = r));
    const { events } = setup([held]);
    events.received(TARGET, event(), AT, 1n);
    let drained = false;
    const done = events.drain().then(() => (drained = true));
    await new Promise((r) => setTimeout(r, 10));
    expect(drained).toBe(false);
    release("inserted");
    await done;
    expect(drained).toBe(true);
  });
});
