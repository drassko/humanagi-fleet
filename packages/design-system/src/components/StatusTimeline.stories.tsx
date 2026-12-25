import type { Meta, StoryObj } from "@storybook/react-vite";
import { CirclePlay, Flag, OctagonAlert, Pause } from "lucide-react";
import { expect, fn, userEvent, within } from "storybook/test";
import { StatusTimeline, type TimelineMark } from "./StatusTimeline";

// Synthetic times (CLAUDE.md §5.2): a 2-hour period from 06:00 UTC.
const FROM = Date.UTC(2026, 11, 25, 6, 0, 0);
const MIN = 60_000;
const TO = FROM + 120 * MIN;
const t = (m: number) => FROM + m * MIN;
const hhmm = (ms: number) => new Date(ms).toISOString().slice(11, 16);

const lanes = [
  {
    id: "state",
    label: "State",
    spans: [
      {
        id: "s1",
        from: t(0),
        to: t(30),
        label: `Navigating ${hhmm(t(0))}–${hhmm(t(30))}`,
        status: "navigating" as const,
      },
      {
        id: "s2",
        from: t(30),
        to: t(42),
        label: `Error ${hhmm(t(30))}–${hhmm(t(42))}`,
        status: "error" as const,
      },
      { id: "s3", from: t(42), to: t(60), label: "State unknown", pattern: "dashed" as const },
      {
        id: "s4",
        from: t(60),
        to: t(120),
        label: `Offline ${hhmm(t(60))}–${hhmm(t(120))}`,
        status: "offline" as const,
      },
    ],
  },
  {
    id: "position",
    label: "Position",
    spans: [
      { id: "p1", from: t(30), to: t(36), label: "Stop 6 min" },
      {
        id: "p2",
        from: t(60),
        to: t(75),
        label: "No position recorded",
        pattern: "dashed" as const,
      },
    ],
  },
];
const marks: TimelineMark[] = [
  { id: "m1", at: t(2), label: `Mission started ${hhmm(t(2))}`, icon: CirclePlay },
  { id: "m2", at: t(30), label: `Error raised: position lost ${hhmm(t(30))}`, icon: OctagonAlert },
  { id: "m3", at: t(50), label: `Pause command ${hhmm(t(50))}`, icon: Pause },
];
const ticks = [0, 30, 60, 90, 120].map((m) => ({ at: t(m), label: hhmm(t(m)) }));

const meta = {
  title: "Components/StatusTimeline",
  component: StatusTimeline,
  args: { label: "SIM-03", from: FROM, to: TO, lanes, marks, ticks, moment: t(33), onSelect: fn() },
  decorators: [
    (Story) => (
      <div className="w-[48rem]">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof StatusTimeline>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Empty: Story = {
  args: { lanes: [{ id: "state", label: "State", spans: [] }], marks: [] },
};
export const ManyMarks: Story = {
  args: {
    marks: Array.from({ length: 200 }, (_, i) => ({
      id: `w${i}`,
      at: t(i * 0.5),
      label: `Waypoint reported ${i}`,
      icon: Flag,
    })),
  },
};
export const OffsetChange: Story = {
  args: {
    ticks: [
      ...ticks.slice(0, 2),
      { at: t(60), label: "07:00 · UTC+1 → UTC+0", offsetChange: true },
      ...ticks.slice(3),
    ],
  },
};
export const Narrow: Story = {
  decorators: [
    (Story) => (
      <div className="w-96">
        <Story />
      </div>
    ),
  ],
};

export const Keyboard: Story = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    const first = canvas.getByRole("button", { name: /Navigating/ });
    first.focus();
    await userEvent.keyboard("{ArrowRight}");
    await expect(canvas.getByRole("button", { name: /Mission started/ })).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect(args.onSelect).toHaveBeenCalled();
  },
};
