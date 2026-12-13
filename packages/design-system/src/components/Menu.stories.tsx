import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, screen, userEvent, waitFor, within } from "storybook/test";
import { Menu } from "./Menu";

const meta = {
  title: "Components/Menu",
  component: Menu,
  args: {
    label: "Actions for Ana Petrova",
    items: [
      { type: "action", id: "edit", label: "Edit access", onSelect: fn() },
      { type: "action", id: "resend", label: "Resend invitation", onSelect: fn() },
      { type: "action", id: "suspend", label: "Suspend", tone: "danger", onSelect: fn() },
    ],
  },
} satisfies Meta<typeof Menu>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const Open: Story = {
  play: async ({ canvasElement }) => {
    await userEvent.click(
      within(canvasElement).getByRole("button", { name: "Actions for Ana Petrova" }),
    );
    await waitFor(() => expect(screen.getByRole("menu")).toBeVisible());
  },
};

export const Keyboard: Story = {
  play: async ({ args, canvasElement }) => {
    const trigger = within(canvasElement).getByRole("button", { name: "Actions for Ana Petrova" });
    await userEvent.tab();
    await expect(trigger).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await waitFor(() =>
      expect(screen.getByRole("menuitem", { name: "Edit access" })).toHaveFocus(),
    );
    await userEvent.keyboard("{ArrowDown}");
    await expect(screen.getByRole("menuitem", { name: "Resend invitation" })).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    const resend = args.items[1];
    if (resend?.type === "action") await expect(resend.onSelect).toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(screen.getByRole("menu")).toBeVisible());
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await expect(trigger).toHaveFocus();
  },
};
