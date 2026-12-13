import type { Meta, StoryObj } from "@storybook/react-vite";
import { CircleAlert, LayoutGrid } from "lucide-react";
import { expect, within } from "storybook/test";
import { Icon } from "./Icon";

const meta = {
  title: "Components/Icon",
  component: Icon,
  args: { icon: LayoutGrid },
} satisfies Meta<typeof Icon>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Inline: Story = { args: { size: 16 } };
export const Navigation: Story = { args: { size: 20 } };

export const WithLabel: Story = {
  args: { icon: CircleAlert, label: "Attention" },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole("img", { name: "Attention" })).toBeVisible();
  },
};
