import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
import { Tooltip } from "./Tooltip";

const meta = {
  title: "Components/Tooltip",
  component: Tooltip,
  args: {
    content: "Collapse the menu",
    children: (
      <button type="button" className="rounded-md border border-hf-control bg-hf-raised px-3 py-1">
        Menu
      </button>
    ),
  },
} satisfies Meta<typeof Tooltip>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body);
    await userEvent.tab();
    await expect(within(canvasElement).getByRole("button", { name: "Menu" })).toHaveFocus();
    await waitFor(() => expect(body.getByText("Collapse the menu")).toBeVisible());
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(body.queryByText("Collapse the menu")).toBeNull());
  },
};

/** Left open, so axe checks the tooltip's own markup. */
export const Open: Story = {
  play: async ({ canvasElement }) => {
    await userEvent.tab();
    const body = within(canvasElement.ownerDocument.body);
    await waitFor(() => expect(body.getByText("Collapse the menu")).toBeVisible());
  },
};
