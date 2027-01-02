import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect } from "storybook/test";
import { PoiDiamond, type PoiState } from "./PoiDiamond";

const STATES: PoiState[] = [
  "pending",
  "captured",
  "uploaded",
  "lost",
  "skipped",
  "not_started",
  "not_captured",
  "progress_unknown",
  "on_robot",
];

const meta = {
  title: "Components/PoiDiamond",
  component: PoiDiamond,
  args: { state: "pending" },
} satisfies Meta<typeof PoiDiamond>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Pending: Story = {};
export const Uploaded: Story = { args: { state: "uploaded" } };
export const AllStates: Story = {
  render: () => (
    <ul className="flex flex-col gap-2">
      {STATES.map((s) => (
        <li key={s} className="flex items-center gap-2 text-small text-hf-secondary">
          <PoiDiamond state={s} />
          {s}
        </li>
      ))}
    </ul>
  ),
  play: async ({ canvasElement }) => {
    // Decorative: the diamonds are hidden from assistive technology; the word carries the state.
    const svgs = canvasElement.querySelectorAll("svg");
    await expect(svgs).toHaveLength(STATES.length);
    for (const svg of svgs) await expect(svg.parentElement).toHaveAttribute("aria-hidden", "true");
  },
};
