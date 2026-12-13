import type { Meta, StoryObj } from "@storybook/react-vite";
import { SeverityBadge } from "./SeverityBadge";

const meta = {
  title: "Components/SeverityBadge",
  component: SeverityBadge,
  args: { severity: "alarm" },
} satisfies Meta<typeof SeverityBadge>;
export default meta;
type Story = StoryObj<typeof meta>;

export const AllSeverities: Story = {
  render: () => (
    <div className="flex gap-2">
      {(["critical", "alarm", "warning", "info", "ok"] as const).map((severity) => (
        <SeverityBadge key={severity} severity={severity} />
      ))}
    </div>
  ),
};
export const Critical: Story = { args: { severity: "critical" } };
