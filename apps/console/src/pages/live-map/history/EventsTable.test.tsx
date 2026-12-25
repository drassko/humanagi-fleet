// Synthetic test data: made-up entries, not real robot history (CLAUDE.md §5.2).
/**
 * The history events table (F-14b Technical Plan §5, F14b-R6) in both themes
 * with axe: 500 rows a page with Previous and Next, the robot and kind
 * filters, and "Go to" handing back the entry's key and time.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import type { Entry } from "../../../map/history-model";
import { ThemeProvider } from "../../../shell/ThemeProvider";
import { expectNoAxeViolations } from "../../../test/axe";
import { EVENTS_PAGE, EventsTable } from "./EventsTable";

const R1 = "7b000000-0000-4000-8000-000000000001";
const R2 = "7b000000-0000-4000-8000-000000000002";
const ROBOTS = [
  { id: R1, name: "Q-01" },
  { id: R2, name: "Q-02" },
];
const T0 = Date.UTC(2026, 11, 25, 8);

/** `n` events for Q-01 a second apart, then one stop for Q-02. */
function entries(n: number): Entry[] {
  const events: Entry[] = Array.from({ length: n }, (_, i) => ({
    key: `${R1}.event.${i}`,
    robotId: R1,
    kind: "event",
    at: T0 + i * 1000,
    to: null,
    word: `Capture done ${i}`,
    node: null,
    detail: "",
    icon: null,
  }));
  return [
    ...events,
    {
      key: `${R2}.stop.0`,
      robotId: R2,
      kind: "stop",
      at: T0 + n * 1000,
      to: T0 + n * 1000 + 90_000,
      word: "Stop",
      node: null,
      detail: "",
      icon: null,
    },
  ];
}

let root: Root | undefined;
afterEach(() => {
  root?.unmount();
  root = undefined;
  document.body.replaceChildren();
});

function mount(list: Entry[]) {
  const onGoTo = vi.fn();
  root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => {
    root?.render(
      <ThemeProvider>
        <EventsTable entries={list} robots={ROBOTS} onGoTo={onGoTo} timeZone="UTC" />
      </ThemeProvider>,
    );
  });
  return { onGoTo };
}

const table = () => page.getByRole("region", { name: "Events" });

for (const theme of ["dark", "light"] as const) {
  describe(`the events table (${theme})`, () => {
    beforeEach(() => {
      document.documentElement.dataset.theme = theme;
    });

    it("shows 500 rows a page, with Previous and Next", async () => {
      mount(entries(EVENTS_PAGE + 10));
      await expect.element(table().getByText("Capture done 0", { exact: true })).toBeVisible();
      expect(
        table().getByText(`Capture done ${EVENTS_PAGE}`, { exact: true }).elements(),
      ).toHaveLength(0);
      await userEvent.click(table().getByRole("button", { name: "Next" }));
      await expect
        .element(table().getByText(`Capture done ${EVENTS_PAGE}`, { exact: true }))
        .toBeVisible();
      await expect.element(table().getByText("Stop", { exact: true })).toBeVisible();
      expect(table().getByText("Capture done 0", { exact: true }).elements()).toHaveLength(0);
      await userEvent.click(table().getByRole("button", { name: "Previous" }));
      await expect.element(table().getByText("Capture done 0", { exact: true })).toBeVisible();
      await expectNoAxeViolations();
    });

    it("shows no pagination for one page, filters by kind, and goes to an entry", async () => {
      const { onGoTo } = mount(entries(3));
      await expect.element(table().getByText("Capture done 2", { exact: true })).toBeVisible();
      expect(page.getByRole("navigation", { name: "Pagination" }).elements()).toHaveLength(0);
      await userEvent.click(table().getByRole("combobox", { name: "Kind" }));
      await userEvent.click(page.getByRole("option", { name: "Stops" }));
      await expect.element(table().getByText("Stop", { exact: true })).toBeVisible();
      expect(table().getByText("Capture done 0", { exact: true }).elements()).toHaveLength(0);
      await expect.element(table().getByText("90 s")).toBeVisible();
      await userEvent.click(table().getByRole("button", { name: "Go to" }));
      expect(onGoTo).toHaveBeenCalledWith(`${R2}.stop.0`, T0 + 3000);
      await expectNoAxeViolations();
    });
  });
}
