import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { Tag } from "./Tag";

const meta = { title: "Components/Tag", component: Tag, args: { state: "active" } } satisfies Meta<
  typeof Tag
>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Invited: Story = { args: { state: "invited" } };
export const Active: Story = {};
export const Suspended: Story = { args: { state: "suspended" } };
export const Expired: Story = { args: { state: "expired" } };
export const AllStates: Story = {
  render: () => (
    <div className="flex gap-2">
      <Tag state="invited" />
      <Tag state="active" />
      <Tag state="suspended" />
      <Tag state="expired" />
    </div>
  ),
  play: async ({ canvasElement }) => {
    for (const word of ["Invited", "Active", "Suspended", "Expired"]) {
      await expect(within(canvasElement).getByText(word)).toBeVisible();
    }
  },
};
