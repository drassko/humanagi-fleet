import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { channelOf, LIVE_EVENT_TYPES, parseLiveEventClient, type LiveEvent } from "./events.js";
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

  it("refuses unknown fields, bad IDs and unknown types", () => {
    expect(() => encodeLiveEvent({ ...EVENT, extra: 1 } as LiveEvent)).toThrow();
    expect(() => encodeLiveEvent({ ...EVENT, siteId: "x" })).toThrow();
    expect(decodeLiveEvent(JSON.stringify({ ...EVENT, type: "robot.pose" }))).toBeNull();
    expect(decodeLiveEvent("{not json")).toBeNull();
    expect(decodeLiveEvent("x".repeat(2000))).toBeNull();
  });

  it("agrees with the browser-safe check on valid and invalid events", () => {
    expect(checkLiveEvent(EVENT)).toBe(encodeLiveEvent(EVENT));
    expect(() => checkLiveEvent({ ...EVENT, tenantId: "x" })).toThrow();
    expect(parseLiveEventClient({ ...EVENT, type: "robot.pose" })?.type).toBe("robot.pose");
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
