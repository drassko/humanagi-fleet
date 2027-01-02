// Synthetic story data (CLAUDE.md §5.2): made-up POI names and reasons.
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { PoiProgress, type PoiProgressRow } from "./PoiProgress";

const ROWS: PoiProgressRow[] = [
  { id: "p1", name: "Pump P-101", state: "uploaded", reason: "Waiting for analysis" },
  {
    id: "p2",
    name: "Valve V-7",
    state: "captured",
    reason: "Uploading 1 of 3",
    extras: ["1 capture lost"],
    details: ["capture 3: lost (disk full)"],
  },
  {
    id: "p3",
    name: "Tank T-2",
    state: "skipped",
    reason: "Path blocked",
    details: ["visual: path blocked"],
  },
  { id: "p4", name: "Motor M-4", state: "pending", reason: null },
];

const meta = {
  title: "Components/PoiProgress",
  component: PoiProgress,
  args: { rows: ROWS, counted: 3, total: 4 },
} satisfies Meta<typeof PoiProgress>;
export default meta;
type Story = StoryObj<typeof meta>;

export const During: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByText("Pump P-101")).toBeVisible();
    await expect(c.getByText("Uploaded")).toBeVisible();
    // Keyboard: a row with details is a button that opens inline.
    const valve = c.getByRole("button", { name: /Valve V-7/ });
    valve.focus();
    await userEvent.keyboard("{Enter}");
    await expect(valve).toHaveAttribute("aria-expanded", "true");
    await expect(c.getByText("capture 3: lost (disk full)")).toBeVisible();
  },
};

export const EndedWithoutEvidence: Story = {
  args: {
    counted: 3,
    total: 4,
    rows: [
      {
        id: "a",
        name: "Pump P-101",
        state: "not_captured",
        reason: "Not captured: the run aborted",
      },
      {
        id: "b",
        name: "Valve V-7",
        state: "progress_unknown",
        reason: "The run completed, but the robot recorded no capture or skip here",
      },
      {
        id: "c",
        name: "Tank T-2",
        state: "not_started",
        reason: "Run never started. The robot did not take the files in time.",
      },
      {
        id: "d",
        name: "Unknown POI (node 12)",
        state: "lost",
        reason: "2 captures lost",
        details: ["capture 1: lost (checksum)"],
      },
    ],
  },
};

export const ShimRun: Story = {
  args: {
    counted: 0,
    total: 2,
    rows: [
      {
        id: "a",
        name: "Pump P-101",
        state: "on_robot",
        reason: "Uploads from this robot are not supported yet (F-34)",
      },
      {
        id: "b",
        name: "Valve V-7",
        state: "on_robot",
        reason: "Uploads from this robot are not supported yet (F-34)",
      },
    ],
  },
};

export const LongList: Story = {
  args: {
    counted: 12,
    total: 40,
    rows: Array.from({ length: 40 }, (_, i) => ({
      id: `p${i}`,
      name: `Asset ${i + 1}`,
      state: i < 12 ? ("uploaded" as const) : ("pending" as const),
      reason: i < 12 ? "Waiting for analysis" : null,
    })),
  },
};
