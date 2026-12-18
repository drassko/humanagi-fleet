import type { Meta, StoryObj } from "@storybook/react-vite";
import { ProgressBar } from "./ProgressBar";

const meta = {
  title: "Components/ProgressBar",
  component: ProgressBar,
  args: { value: 4, max: 9, label: "Route A · waypoint 4 of 9" },
  decorators: [
    (Story) => (
      <div className="w-64">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof ProgressBar>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Start: Story = { args: { value: 0, label: "Route A · waypoint 0 of 9" } };
export const Done: Story = { args: { value: 9, label: "Route A · waypoint 9 of 9" } };
