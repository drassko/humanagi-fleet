// Synthetic test data: invented robots and positions (CLAUDE.md §5.2).
/**
 * The live map's list (F-14a plan item 41): every reason code shows its
 * Technical Plan §8 sentence; "Low" below 50 %; unchecking a robot asks to hide
 * it; selecting a name selects the robot; the sort order of the fleet grid.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import type { NotOnMapReason } from "../maps/maps-api";
import type { Track } from "../../map/pose-store";
import { RobotList, sortRobots, type ListRobot } from "./RobotList";
import { confidenceText, reasonSentence } from "./words";

const NOW = Date.parse("2026-12-23T10:00:00Z");
const OLD_MAP = "3a000000-0000-4000-8000-0000000000b2";

let root: Root | undefined;
afterEach(() => {
  root?.unmount();
  root = undefined;
  document.body.replaceChildren();
});

const track = (onMap: boolean, reason?: Exclude<NotOnMapReason, "no_position_at_site">): Track => ({
  robotId: "r",
  topSpeedMps: null,
  latest: {
    at: NOW,
    frame: "map",
    x: 1,
    y: 1,
    heading: 0,
    confidence: 0.49,
    mapVersion: 0,
    basis: onMap ? "assumed" : null,
    onMap,
    ...(reason === undefined ? {} : { reason }),
    ...(reason === "replaced_map" ? { reasonMapId: OLD_MAP } : {}),
  },
  points: [],
});

const robot = (n: number, over: Partial<ListRobot>): ListRobot => ({
  id: `7b000000-0000-4000-8000-00000000000${n}`,
  name: `Q-0${n}`,
  status: "idle",
  batteryPercent: 80,
  lastSeenAt: NOW - 240_000,
  track: undefined,
  ...over,
});

function mount(robots: ListRobot[]) {
  const onShow = vi.fn();
  const onSelect = vi.fn();
  root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() =>
    root?.render(
      <RobotList
        robots={robots}
        hidden={new Set()}
        onShow={onShow}
        selected={null}
        onSelect={onSelect}
        positionsAvailable
        labels={new Map([[OLD_MAP, "Map 1"]])}
        now={NOW}
        timeZone="UTC"
      />,
    ),
  );
  return { onShow, onSelect };
}

describe("RobotList (F-14a)", () => {
  it("shows each reason's sentence, word for word", async () => {
    mount([
      robot(1, { track: track(false, "before_first_map") }),
      robot(2, { track: track(false, "not_localized") }),
      robot(3, { track: track(false, "gps") }),
      robot(4, { track: track(false, "replaced_map") }),
      robot(5, { track: track(false, "unknown_version") }),
      robot(6, {}),
    ]);
    const away = page.getByRole("region", { name: "Not on this map" });
    for (const sentence of [
      "Position from before this site's first map",
      "Not localized",
      "Reports a GPS position",
      "On Map 1, replaced",
      "Reports an unknown map version",
      "No position recorded at this site",
    ]) {
      await expect.element(away.getByText(sentence, { exact: true })).toBeVisible();
    }
    expect(reasonSentence("replaced_map")).toBe("On a replaced map, replaced");
  });

  it("says Low below 50 % and shows last seen in the site's time, 24-hour", async () => {
    mount([robot(1, { track: track(true) })]);
    const on = page.getByRole("region", { name: "Robots on this map" });
    await expect.element(on.getByText("49 % · Low")).toBeVisible();
    await expect.element(on.getByText("09:56 · 4 min ago")).toBeVisible();
    expect(confidenceText(0.5)).toBe("50 %");
    expect(confidenceText(null)).toBe("—");
  });

  it("asks to hide a robot when it is unchecked, and selects one by its name", async () => {
    const { onShow, onSelect } = mount([robot(1, { track: track(true) })]);
    await userEvent.click(page.getByRole("checkbox", { name: "Show Q-01 on map" }));
    expect(onShow).toHaveBeenCalledWith(robot(1, {}).id, false);
    await userEvent.click(page.getByRole("button", { name: "Q-01" }));
    expect(onSelect).toHaveBeenCalledWith(robot(1, {}).id);
  });

  it("sorts Error, then Offline, then by name", () => {
    const sorted = sortRobots([
      { name: "B", status: "idle" as const },
      { name: "C", status: "offline" as const },
      { name: "A", status: "navigating" as const },
      { name: "D", status: "error" as const },
    ]);
    expect(sorted.map((r) => r.name)).toEqual(["D", "C", "A", "B"]);
  });
});
