// Synthetic test data: an invented robot and position (CLAUDE.md §5.2).
/**
 * The live map's popover (F-14a plan item 41): x, y, heading, confidence, the
 * Map label and basis, last seen in the site's time zone; "Open robot" is a link.
 */
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { page } from "vitest/browser";
import { headingDegrees, RobotPopover } from "./RobotPopover";

const NOW = Date.parse("2026-12-23T10:00:00Z");
const ROBOT = "7b000000-0000-4000-8000-000000000001";

let root: Root | undefined;
afterEach(() => {
  root?.unmount();
  root = undefined;
  document.body.replaceChildren();
});

function mount() {
  const rootRoute = createRootRoute({
    component: () => (
      <RobotPopover
        robotId={ROBOT}
        name="Q-01"
        status="navigating"
        latest={{
          at: NOW - 5_000,
          frame: "map",
          x: 12.345,
          y: -0.5,
          heading: -Math.PI / 2,
          confidence: 0.8,
          mapVersion: 7,
          basis: "reported",
          onMap: true,
        }}
        place="Map 2 · v7 (reported)"
        lastSeenAt={NOW - 60_000}
        now={NOW}
        timeZone="Asia/Tokyo"
      />
    ),
  });
  const robotRoute = createRoute({ getParentRoute: () => rootRoute, path: "/fleet/$robotId" });
  const router = createRouter({
    routeTree: rootRoute.addChildren([robotRoute]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => root?.render(<RouterProvider router={router} />));
}

describe("RobotPopover (F-14a)", () => {
  it("shows the position, heading, confidence, Map and last seen, and links to the robot", async () => {
    mount();
    const popover = page.getByRole("dialog", { name: "Q-01 on the map" });
    await expect.element(popover.getByText("x 12.35 m · y -0.50 m")).toBeVisible();
    await expect.element(popover.getByText("270°")).toBeVisible();
    await expect.element(popover.getByText("80 %")).toBeVisible();
    await expect.element(popover.getByText("Map 2 · v7 (reported)")).toBeVisible();
    // 09:59 UTC is 18:59 in Tokyo.
    await expect.element(popover.getByText("18:59 · 1 min ago")).toBeVisible();
    await expect
      .element(popover.getByRole("link", { name: "Open robot" }))
      .toHaveAttribute("href", `/fleet/${ROBOT}`);
  });

  it("turns radians into whole degrees, 0–359", () => {
    expect(headingDegrees(0)).toBe(0);
    expect(headingDegrees(Math.PI)).toBe(180);
    expect(headingDegrees(-Math.PI / 2)).toBe(270);
    expect(headingDegrees(2 * Math.PI)).toBe(0);
  });
});
