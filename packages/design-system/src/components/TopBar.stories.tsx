import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";
import { TopBar } from "./TopBar";

function Demo() {
  const [theme, setTheme] = useState("dark");
  return (
    <TopBar
      start={<span className="text-body-strong text-hf-primary">Plant A</span>}
      center={<span className="text-hf-muted">Search robots, POIs, alarms</span>}
      user={{ name: "Ana Petrova", email: "ana.petrova@example.test" }}
      menuItems={[
        { type: "action", id: "profile", label: "Profile", onSelect: () => undefined },
        {
          type: "radio",
          id: "theme",
          label: "Theme",
          options: [
            { value: "dark", label: "Dark" },
            { value: "light", label: "Light" },
          ],
          value: theme,
          onValueChange: setTheme,
        },
        { type: "action", id: "signout", label: "Sign out", onSelect: () => undefined },
      ]}
    />
  );
}

const meta = { title: "Components/TopBar", component: Demo } satisfies Meta<typeof Demo>;
export default meta;
type Story = StoryObj<typeof meta>;

const menuButton = (el: HTMLElement) =>
  within(el).getByRole("button", { name: /^AP, account menu for Ana Petrova/ });

export const Default: Story = {};

export const Open: Story = {
  play: async ({ canvasElement }) => {
    await userEvent.click(menuButton(canvasElement));
    await waitFor(() => expect(screen.getByRole("menu")).toBeVisible());
  },
};

export const KeyboardTheme: Story = {
  play: async ({ canvasElement }) => {
    const trigger = menuButton(canvasElement);
    trigger.focus();
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(screen.getByRole("menuitem", { name: "Profile" })).toHaveFocus());
    await userEvent.keyboard("{ArrowDown}{ArrowDown}");
    const light = screen.getByRole("menuitemradio", { name: "Light" });
    await expect(light).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await userEvent.keyboard("{Enter}");
    await waitFor(() =>
      expect(screen.getByRole("menuitemradio", { name: "Light" })).toHaveAttribute(
        "aria-checked",
        "true",
      ),
    );
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await expect(trigger).toHaveFocus();
  },
};
