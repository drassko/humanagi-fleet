import type { Meta, StoryObj } from "@storybook/react-vite";
import { UserPlus, Users } from "lucide-react";
import { fn } from "storybook/test";
import { EmptyState } from "./EmptyState";

const meta = {
  title: "Components/EmptyState",
  component: EmptyState,
  args: { icon: Users, title: "No users yet" },
} satisfies Meta<typeof EmptyState>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const WithAction: Story = {
  args: {
    description: "Invite people to give them access to this tenant.",
    action: { variant: "primary", icon: UserPlus, children: "Invite a person", onClick: fn() },
  },
};
