import type { Meta, StoryObj } from "@storybook/react-vite";
import {
  Bell,
  ClipboardList,
  FileText,
  Map,
  Route,
  ScanLine,
  Search,
  Truck,
  Users,
} from "lucide-react";
import { useState } from "react";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";
import { Icon } from "../components/Icon";
import { SideNav, type NavItem } from "../components/SideNav";
import { TopBar } from "../components/TopBar";

const ITEMS: NavItem[] = [
  { id: "fleet", label: "Fleet", icon: Truck, href: "#fleet" },
  { id: "map", label: "Live map", icon: Map, href: "#map" },
  { id: "missions", label: "Missions", icon: Route, href: "#missions" },
  { id: "inspections", label: "Inspections", icon: ScanLine, href: "#inspections" },
  { id: "alarms", label: "Alarms", icon: Bell, href: "#alarms", badge: 4 },
  { id: "reports", label: "Reports", icon: FileText, href: "#reports" },
  { id: "robots", label: "Robots", icon: ClipboardList, href: "#robots" },
  { id: "users", label: "Users and roles", icon: Users, href: "#users" },
];

/** The console's frame (F-02): side navigation and top bar around a page. */
function Shell({ initiallyCollapsed = false }: { initiallyCollapsed?: boolean }) {
  const [collapsed, setCollapsed] = useState(initiallyCollapsed);
  const [theme, setTheme] = useState("dark");
  return (
    <div className="flex h-160 overflow-hidden rounded-lg border border-hf-subtle">
      <SideNav
        items={ITEMS}
        groups={[{ id: "admin", label: "Admin", itemIds: ["robots", "users"] }]}
        currentId="users"
        collapsed={collapsed}
        onCollapsedChange={setCollapsed}
        header={<span className="text-body-strong text-hf-primary">Acme · Plant A</span>}
      />
      <div className="flex min-w-0 flex-1 flex-col">
        <TopBar
          start={<span className="text-body-strong text-hf-primary">Plant A</span>}
          center={
            <span className="flex items-center gap-2 text-hf-muted">
              <Icon icon={Search} />
              Search robots, POIs, alarms
            </span>
          }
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
        <main className="flex-1 bg-hf-canvas p-8">
          <h1 className="text-h1 text-hf-primary">Users and roles</h1>
          <p className="mt-2 text-hf-secondary">
            Chosen theme: {theme === "dark" ? "Dark" : "Light"}
          </p>
        </main>
      </div>
    </div>
  );
}

const meta = { title: "Compositions/Shell", component: Shell } satisfies Meta<typeof Shell>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Expanded: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("link", { name: "Users and roles" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    await expect(canvas.getByText("4")).toBeVisible();
  },
};

export const Collapsed: Story = { args: { initiallyCollapsed: true } };

export const ByKeyboard: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.tab();
    const burger = canvas.getByRole("button", { name: "Collapse menu" });
    await expect(burger).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect(canvas.getByRole("button", { name: "Expand menu" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    const avatar = canvas.getByRole("button", { name: /^AP, account menu/ });
    avatar.focus();
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(screen.getByRole("menuitem", { name: "Profile" })).toHaveFocus());
    await userEvent.keyboard("{ArrowDown}{ArrowDown}{Enter}");
    await waitFor(() => expect(canvas.getByText("Chosen theme: Light")).toBeVisible());
    if (screen.queryByRole("menu")) await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await expect(avatar).toHaveFocus();
  },
};

export const AvatarMenuOpen: Story = {
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole("button", { name: /^AP, account menu/ }));
    await waitFor(() => expect(screen.getByRole("menu")).toBeVisible());
  },
};
