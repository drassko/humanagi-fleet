// The dev fleet's control channel (F-43): parsing typed lines, and running them
// against a fleet of SimRobots with no server. Synthetic data (CLAUDE.md §5.2).
import { afterEach, describe, expect, it, vi } from "vitest";
import { Activity, LinkType } from "@humanagi/proto";
import { applyControl, HELP, parseControl, words } from "./control.js";
import type { SimRobot } from "./robot.js";
import { parseScript, runScript, type ScriptHandle } from "./script.js";
import { newRobot } from "./test/helpers.js";

describe("parseControl", () => {
  it("splits words and keeps quoted text together", () => {
    expect(words('SIM-08 error position_lost "Lost near WP 2"')).toEqual([
      "SIM-08",
      "error",
      "position_lost",
      "Lost near WP 2",
    ]);
  });

  it("reads help, list, a blank line and script on/off", () => {
    expect(parseControl("help")).toEqual({ kind: "help" });
    expect(parseControl("  list ")).toEqual({ kind: "list" });
    expect(parseControl("   ")).toBeNull();
    expect(parseControl("SIM-16 script off")).toEqual({
      kind: "script",
      robot: "SIM-16",
      on: false,
    });
    expect(parseControl("SIM-16 script maybe")).toEqual({ error: "script takes on or off" });
  });

  it.each([
    ["SIM-03 battery 12", { type: "battery", percent: 12 }],
    ["SIM-03 battery 40 charging", { type: "battery", percent: 40, charging: true }],
    ["SIM-03 link wifi 35", { type: "link", link: "wifi", signal: 35 }],
    [
      'SIM-08 error position_lost "Lost (synthetic)"',
      { type: "error", reason: "position_lost", message: "Lost (synthetic)" },
    ],
    ["SIM-08 clear", { type: "clear" }],
    ['SIM-10 maintenance "Arm (synthetic)"', { type: "maintenance", reason: "Arm (synthetic)" }],
    ["SIM-10 maintenance-end", { type: "maintenance-end" }],
    ["SIM-01 activity charging", { type: "activity", activity: "charging" }],
    ["SIM-04 offline 30", { type: "offline", forS: 30 }],
    ["SIM-13 run", { type: "run" }],
  ])("reads %s", (line, action) => {
    expect(parseControl(line)).toEqual({ kind: "action", robot: line.split(" ")[0], action });
  });

  it.each([
    ["SIM-03", /needs a command/],
    ["SIM-03 dance", /unknown action dance/],
    ["SIM-03 battery", /percent from 0 to 100/],
    ["SIM-03 battery 12 fast", /optionally, the word charging/],
    ["SIM-03 link lora 4", /link needs a type/],
    ["SIM-03 error", /error needs a reason/],
    ["SIM-03 error melted", /unknown error reason melted/],
    ["SIM-03 offline soon", /positive forS/],
    ["SIM-03 activity flying", /activity is one of/],
  ])("refuses %s", (line, message) => {
    const parsed = parseControl(line);
    expect(parsed && "error" in parsed ? parsed.error : "").toMatch(message);
  });
});

describe("applyControl", () => {
  let robots: SimRobot[] = [];
  let scripts: ScriptHandle[] = [];
  afterEach(async () => {
    for (const s of scripts) s.stop();
    await Promise.all(robots.map((r) => r.stop()));
    robots = [];
    scripts = [];
    vi.useRealTimers();
  });

  /** SIM-01 (no script) and SIM-16 (a script) started; SIM-09 in the scene, not started. */
  function fleet(apply = vi.fn()) {
    const sim01 = newRobot(1, { waypointMs: 60_000 });
    const sim16 = newRobot(1, { waypointMs: 60_000 });
    robots.push(sim01, sim16);
    const script = runScript(
      parseScript({ repeat: true, steps: [{ afterS: 1, do: "clear" }] }, "SIM-16"),
      { apply, log: () => undefined },
    );
    scripts.push(script);
    const out: string[] = [];
    const run = (line: string) => {
      const parsed = parseControl(line);
      if (parsed)
        applyControl(
          {
            robots: new Map([
              ["SIM-01", sim01],
              ["SIM-16", sim16],
            ]),
            scripts: new Map([["SIM-16", script]]),
            missionName: "example-mission.json",
          },
          ["SIM-01", "SIM-09", "SIM-16"],
          parsed,
          (l) => out.push(l),
        );
    };
    return { sim01, sim16, script, out, run };
  }

  it("changes a robot and says so", () => {
    const { sim01, out, run } = fleet();
    run("SIM-01 battery 9");
    run("SIM-01 link cellular_4g 30");
    expect(sim01.report).toMatchObject({
      battery: 9,
      link: { type: LinkType.LINK_TYPE_CELLULAR_4G, signalPercent: 30 },
    });
    run("SIM-01 run");
    expect(sim01.state.activity).toBe(Activity.ACTIVITY_NAVIGATING);
    expect(out).toEqual(["SIM-01: battery done", "SIM-01: link done", "SIM-01: run done"]);
  });

  it("tells an unknown robot from one not started, and changes nothing", () => {
    const { out, run } = fleet();
    run("SIM-99 battery 9");
    run("SIM-09 battery 9");
    expect(out).toEqual(["no robot SIM-99 in the scene", "SIM-09 is not started in this scene"]);
  });

  it("refuses an action that does not fit, with its reason, and changes nothing", () => {
    const { sim01, out, run } = fleet();
    const before = { ...sim01.state };
    run("SIM-01 clear");
    expect(out).toEqual(["SIM-01: clear refused: clear needs error (now idle)"]);
    expect(sim01.state).toEqual(before);
  });

  it("prints a parse error", () => {
    const { out, run } = fleet();
    run("SIM-01 dance");
    expect(out[0]).toMatch(/unknown action dance/);
  });

  it("script off and on; on twice leaves one chain; a robot without a script says so", () => {
    vi.useFakeTimers();
    const apply = vi.fn();
    const { script, out, run } = fleet(apply);
    run("SIM-16 script off");
    expect(script.enabled).toBe(false);
    vi.advanceTimersByTime(5_000);
    expect(apply).not.toHaveBeenCalled();
    run("SIM-16 script on");
    run("SIM-16 script on");
    vi.advanceTimersByTime(1_000);
    expect(apply).toHaveBeenCalledTimes(1);
    run("SIM-01 script on");
    expect(out).toEqual([
      "SIM-16: script off",
      "SIM-16: script on (from step 1)",
      "SIM-16: script on (from step 1)",
      "SIM-01 has no script",
    ]);
  });

  it("lists every scene robot, and prints the help", () => {
    const { out, run } = fleet();
    run("list");
    expect(out).toEqual([
      "SIM-01  idle  battery 80 %  offline  script none",
      "SIM-09  not started",
      "SIM-16  idle  battery 80 %  offline  script on",
    ]);
    run("help");
    expect(out.at(-1)).toBe(HELP);
  });
});
