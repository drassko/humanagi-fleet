import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { channelOf, LIVE_EVENT_TYPES, parseLiveEventClient, type LiveEvent } from "./events.js";
import { LiveEventInvalid } from "./bus.js";
import { checkLiveEvent } from "./memory.js";
import { decodeLiveEvent, encodeLiveEvent, LiveEventSchema, liveWireContract } from "./schema.js";

const FILE = new URL("./schema/live-event.schema.json", import.meta.url);
const EVENT: LiveEvent = {
  v: 1,
  type: "test.ping",
  tenantId: "7e000000-0000-4000-8000-000000000001",
  siteId: "5a1e0000-0000-4000-8000-000000000001",
  at: "2026-12-16T10:00:00.000Z",
};

describe("live event schema", () => {
  it("lists exactly LIVE_EVENT_TYPES", () => {
    const literals = (LiveEventSchema.properties.type.anyOf as { const: string }[]).map(
      (t) => t.const,
    );
    expect(literals.sort()).toEqual([...LIVE_EVENT_TYPES].sort());
  });

  it("encodes and decodes a valid event", () => {
    expect(decodeLiveEvent(encodeLiveEvent(EVENT))).toEqual(EVENT);
  });

  it("carries robot.certificate.changed with its robot, on the robot channel (F-07)", () => {
    const event: LiveEvent = {
      ...EVENT,
      type: "robot.certificate.changed",
      robotId: "0b000000-0000-4000-8000-000000000001",
    };
    expect(decodeLiveEvent(encodeLiveEvent(event))).toEqual(event);
    expect(channelOf("robot.certificate.changed")).toBe("hf_live_robot");
  });

  it("carries robot.sensors.changed with its robot, on the robot channel (F-11)", () => {
    const event: LiveEvent = {
      ...EVENT,
      type: "robot.sensors.changed",
      robotId: "0b000000-0000-4000-8000-000000000001",
    };
    expect(decodeLiveEvent(encodeLiveEvent(event))).toEqual(event);
    expect(channelOf("robot.sensors.changed")).toBe("hf_live_robot");
    const withoutRobot: LiveEvent = { ...event };
    delete withoutRobot.robotId;
    expect(() => encodeLiveEvent(withoutRobot)).toThrow(LiveEventInvalid);
  });

  it("carries robot.captures.changed with its robot, on the robot channel (F-12)", () => {
    const event: LiveEvent = {
      ...EVENT,
      type: "robot.captures.changed",
      robotId: "0b000000-0000-4000-8000-000000000001",
    };
    expect(decodeLiveEvent(encodeLiveEvent(event))).toEqual(event);
    expect(channelOf("robot.captures.changed")).toBe("hf_live_robot");
    const withoutRobot: LiveEvent = { ...event };
    delete withoutRobot.robotId;
    expect(() => encodeLiveEvent(withoutRobot)).toThrow(LiveEventInvalid);
  });

  it("carries robot.moved with its robot, on the robot channel (F-14a)", () => {
    const event: LiveEvent = {
      ...EVENT,
      type: "robot.moved",
      robotId: "0b000000-0000-4000-8000-000000000001",
    };
    expect(decodeLiveEvent(encodeLiveEvent(event))).toEqual(event);
    expect(channelOf("robot.moved")).toBe("hf_live_robot");
    const withoutRobot: LiveEvent = { ...event };
    delete withoutRobot.robotId;
    expect(() => encodeLiveEvent(withoutRobot)).toThrow(LiveEventInvalid);
  });

  it("carries site.maps.changed with its site only, on the site channel (F-14a)", () => {
    const event: LiveEvent = { ...EVENT, type: "site.maps.changed" };
    expect(decodeLiveEvent(encodeLiveEvent(event))).toEqual(event);
    expect(channelOf("site.maps.changed")).toBe("hf_live_site");
    // The payload app.map_import_commit sends with pg_notify (migration 20261230100000).
    const fromSql =
      '{"v": 1, "at": "2026-12-23T10:00:00.123Z", "type": "site.maps.changed", ' +
      '"siteId": "5a1e0000-0000-4000-8000-000000000001", ' +
      '"tenantId": "7e000000-0000-4000-8000-000000000001"}';
    expect(decodeLiveEvent(fromSql)).toEqual({ ...event, at: "2026-12-23T10:00:00.123Z" });
    expect(parseLiveEventClient(JSON.parse(fromSql))).toMatchObject({ type: "site.maps.changed" });
  });

  it("carries robot.state with its robot, on the robot channel (F-08)", () => {
    const event: LiveEvent = {
      ...EVENT,
      type: "robot.state",
      robotId: "0b000000-0000-4000-8000-000000000001",
    };
    expect(decodeLiveEvent(encodeLiveEvent(event))).toEqual(event);
    expect(channelOf("robot.state")).toBe("hf_live_robot");
  });

  it("carries robot.command.* with its command, and commandId on nothing else (F-08)", () => {
    const event: LiveEvent = {
      ...EVENT,
      type: "robot.command.queued",
      robotId: "0b000000-0000-4000-8000-000000000001",
      commandId: "c0000000-0000-4000-8000-000000000001",
    };
    expect(decodeLiveEvent(encodeLiveEvent(event))).toEqual(event);
    expect(channelOf("robot.command.changed")).toBe("hf_live_robot");
    expect(() =>
      encodeLiveEvent({ ...EVENT, commandId: "c0000000-0000-4000-8000-000000000001" }),
    ).toThrow();
  });

  it("carries site.route_plan.finished with its plan, and planId on nothing else (F-16)", () => {
    const planId = "d0000000-0000-4000-8000-000000000001";
    const event: LiveEvent = { ...EVENT, type: "site.route_plan.finished", planId };
    expect(decodeLiveEvent(encodeLiveEvent(event))).toEqual(event);
    expect(channelOf("site.route_plan.finished")).toBe("hf_live_site");
    // Not required, exactly as commandId is not.
    expect(() => encodeLiveEvent({ ...EVENT, type: "site.route_plan.finished" })).not.toThrow();
    expect(() => encodeLiveEvent({ ...EVENT, planId })).toThrow();
    expect(() =>
      encodeLiveEvent({ ...EVENT, type: "robot.command.queued", commandId: planId, planId }),
    ).toThrow();
  });

  it("carries site.route.changed with its route, and routeId on nothing else (F-17a)", () => {
    const routeId = "e0000000-0000-4000-8000-000000000001";
    const event: LiveEvent = { ...EVENT, type: "site.route.changed", routeId };
    expect(decodeLiveEvent(encodeLiveEvent(event))).toEqual(event);
    expect(channelOf("site.route.changed")).toBe("hf_live_site");
    expect(() => encodeLiveEvent({ ...EVENT, type: "site.route.changed" })).toThrow();
    expect(() => encodeLiveEvent({ ...EVENT, routeId })).toThrow();
    expect(parseLiveEventClient(event)).toEqual(event);
  });

  it("carries robot.pose with its pose and age, on its own channel (F-08)", () => {
    const robotId = "0b000000-0000-4000-8000-000000000001";
    const map: LiveEvent = {
      ...EVENT,
      type: "robot.pose",
      robotId,
      pose: { frame: "map", x: 12.5, y: -3.25, heading: 1.57, mapVersion: 3, confidence: 0.9 },
      ageMs: 120,
    };
    const geo: LiveEvent = {
      ...map,
      pose: { frame: "geo", lat: 41.9981, lon: 21.4254, heading: 0, accuracy: 2.5 },
    };
    const unknown: LiveEvent = { ...map, pose: { frame: "unknown" } };
    for (const e of [map, geo, unknown]) {
      expect(decodeLiveEvent(encodeLiveEvent(e))).toEqual(e);
      expect(parseLiveEventClient(JSON.parse(encodeLiveEvent(e)))).toEqual(e);
    }
    expect(channelOf("robot.pose")).toBe("hf_live_pose");
    expect(channelOf("robot.state")).toBe("hf_live_robot");
    // A pose belongs to robot.pose only; robot.pose needs its robot and pose.
    expect(() => encodeLiveEvent({ ...EVENT, pose: { frame: "unknown" } })).toThrow();
    expect(() => encodeLiveEvent({ ...EVENT, ageMs: 1 })).toThrow();
    expect(() => encodeLiveEvent({ ...map, pose: undefined } as unknown as LiveEvent)).toThrow();
    expect(() =>
      encodeLiveEvent({ ...map, pose: { frame: "map", x: 1 } } as unknown as LiveEvent),
    ).toThrow();
    expect(() =>
      encodeLiveEvent({ ...geo, pose: { ...geo.pose, lat: 91 } } as LiveEvent),
    ).toThrow();
    // The console drops a malformed pose and keeps the event.
    expect(parseLiveEventClient({ ...map, pose: { frame: "map", x: "1" } })?.pose).toBeUndefined();
  });

  it("refuses unknown fields, bad IDs and unknown types", () => {
    expect(() => encodeLiveEvent({ ...EVENT, extra: 1 } as LiveEvent)).toThrow();
    expect(() => encodeLiveEvent({ ...EVENT, siteId: "x" })).toThrow();
    expect(decodeLiveEvent(JSON.stringify({ ...EVENT, type: "robot.later" }))).toBeNull();
    expect(decodeLiveEvent("{not json")).toBeNull();
    expect(decodeLiveEvent("x".repeat(2000))).toBeNull();
  });

  it("agrees with the browser-safe check on valid and invalid events", () => {
    expect(checkLiveEvent(EVENT)).toBe(encodeLiveEvent(EVENT));
    expect(() => checkLiveEvent({ ...EVENT, tenantId: "x" })).toThrow();
    expect(parseLiveEventClient({ ...EVENT, type: "robot.later" })?.type).toBe("robot.later");
    expect(parseLiveEventClient({ ...EVENT, v: 2 })).toBeNull();
  });

  it("matches the committed live-event.schema.json (UPDATE_SCHEMAS=1 rewrites it)", () => {
    const generated = liveWireContract();
    if (process.env["UPDATE_SCHEMAS"] === "1")
      writeFileSync(FILE, `${JSON.stringify(generated, null, 2)}\n`);
    // Compared as JSON: Prettier formats the committed file.
    expect(JSON.parse(readFileSync(FILE, "utf8"))).toEqual(JSON.parse(JSON.stringify(generated)));
  });
});
