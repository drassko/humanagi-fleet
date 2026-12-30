// Synthetic test data: made-up stop names and node numbers (CLAUDE.md §5.2).
/**
 * The stop list (F-17b plan item 20): drag on the grip with the pointer, keyboard moves, a
 * chain head marked for a block drag, locks and via-points per row, the End row, the stop
 * heading and a "Not planned" cause; axe.
 */
import type { Edit, Target } from "@humanagi/shared/routes";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { expectNoAxeViolations } from "../../test/axe";
import { StopList, type StopRow } from "./StopList";

let root: Root | undefined;
afterEach(() => {
  root?.unmount();
  root = undefined;
  document.body.replaceChildren();
});

const rows: StopRow[] = [
  { poiId: "a", name: "Pump P-1", nodeId: 1, changed: false, heading: 90, chainHead: true },
  {
    poiId: "b",
    name: "Valve V-2",
    nodeId: 2,
    changed: false,
    locked: true,
    via: [{ nodeId: 7, label: "Door D-4 (node 7)" }],
    heading: 270,
  },
  {
    poiId: "c",
    name: "Fan F-3",
    nodeId: 3,
    changed: false,
    notPlanned: "Not planned: via-point at node 9 can't be reached",
  },
];

function mount(disabled = false) {
  const calls = {
    move: vi.fn<(i: number, by: -1 | 1) => void>(),
    edit: vi.fn<(e: Edit) => void>(),
    addVia: vi.fn<(t: Target) => void>(),
    drop: vi.fn<(from: number, to: number) => void>(),
  };
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root?.render(
      <StopList
        stops={rows}
        end={{ name: "Node 0 · home", locked: true, via: [] }}
        disabled={disabled}
        selected={null}
        onSelect={() => undefined}
        onMove={calls.move}
        onRemove={() => undefined}
        onEdit={calls.edit}
        onAddVia={calls.addVia}
        onDrop={calls.drop}
      />,
    );
  });
  return calls;
}

describe("the stop list (F-17b)", () => {
  it("shows locks, via-points, the stop heading, a not-planned cause and the End row", async () => {
    mount();
    await expect.element(page.getByText("via Door D-4 (node 7)")).toBeVisible();
    await expect.element(page.getByText("270°")).toBeVisible();
    await expect.element(page.getByText(/Not planned: via-point at node 9/)).toBeVisible();
    await expect.element(page.getByText("End · Node 0 · home")).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Unlock the leg to Node 0 · home" }))
      .toBeVisible();
    await expectNoAxeViolations();
  });

  it("locks, removes a via-point and arms Add via-point for a row and the end", async () => {
    const calls = mount();
    await page.getByRole("button", { name: "Lock the leg to Pump P-1" }).click();
    expect(calls.edit).toHaveBeenLastCalledWith({ kind: "setLock", target: 0, on: true });
    await page
      .getByRole("button", { name: "Remove via-point Door D-4 (node 7) from the leg to Valve V-2" })
      .click();
    expect(calls.edit).toHaveBeenLastCalledWith({ kind: "removeVia", target: 1, index: 0 });
    await page.getByRole("button", { name: "Add via-point" }).last().click();
    expect(calls.addVia).toHaveBeenLastCalledWith("end");
    await page.getByRole("button", { name: "Remove chain" }).click();
    expect(calls.edit).toHaveBeenLastCalledWith({ kind: "removeChain", index: 2 });
  });

  it("moves by keyboard and drags on the grip with the pointer", async () => {
    const calls = mount();
    await page.getByRole("button", { name: "Move Valve V-2 down" }).click();
    expect(calls.move).toHaveBeenLastCalledWith(1, 1);
    const grips = document.querySelectorAll<HTMLElement>("[title^='Drag']");
    expect(grips[0]?.title).toBe("Drag the chain");
    const target = document.querySelector<HTMLElement>("[data-stop-index='2']");
    const box = target?.getBoundingClientRect();
    act(() => {
      grips[0]?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    });
    act(() => {
      window.dispatchEvent(
        new PointerEvent("pointerup", {
          clientX: (box?.left ?? 0) + 40,
          clientY: (box?.top ?? 0) + 5,
        }),
      );
    });
    expect(calls.drop).toHaveBeenCalledWith(0, 2);
  });

  it("shows locks as words and offers no controls when read-only", async () => {
    mount(true);
    await expect.element(page.getByText("Locked · via Door D-4 (node 7)")).toBeVisible();
    expect(document.querySelectorAll("[title^='Drag']").length).toBe(0);
    await expect
      .element(page.getByRole("button", { name: "Add via-point" }))
      .not.toBeInTheDocument();
  });
});
