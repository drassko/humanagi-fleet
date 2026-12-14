import type { Meta, StoryObj } from "@storybook/react-vite";
import { Bell, ClipboardList, FileText, Map, Route, ScanLine, Truck, Users } from "lucide-react";
import { useState } from "react";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";
import { SideNav, type NavItem } from "./SideNav";

const ITEMS: NavItem[] = [
  { id: "fleet", label: "Fleet", icon: Truck, href: "#fleet" },
  { id: "map", label: "Live map", icon: Map, href: "#map" },
  { id: "missions", label: "Missions", icon: Route, href: "#missions" },
  { id: "inspections", label: "Inspections", icon: ScanLine, href: "#inspections" },
  { id: "alarms", label: "Alarms", icon: Bell, href: "#alarms", badge: 3 },
  { id: "reports", label: "Reports", icon: FileText, href: "#reports" },
  { id: "robots", label: "Robots", icon: ClipboardList, href: "#robots" },
  { id: "users", label: "Users and roles", icon: Users, href: "#users" },
];

function Demo({ initiallyCollapsed = false }: { initiallyCollapsed?: boolean }) {
  const [collapsed, setCollapsed] = useState(initiallyCollapsed);
  const [currentId, setCurrentId] = useState("fleet");
  return (
    <div className="h-160">
      <SideNav
        items={ITEMS}
        groups={[{ id: "admin", label: "Admin", itemIds: ["robots", "users"] }]}
        currentId={currentId}
        renderLink={({ href, children, ...props }) => (
          <a
            href={href}
            {...props}
            onClick={(event) => {
              event.preventDefault();
              setCurrentId(href.slice(1));
            }}
          >
            {children}
          </a>
        )}
        collapsed={collapsed}
        onCollapsedChange={setCollapsed}
        header={<span className="text-body-strong text-hf-primary">Acme · Plant A</span>}
      />
    </div>
  );
}

const meta = { title: "Components/SideNav", component: Demo } satisfies Meta<typeof Demo>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Expanded: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("link", { name: "Fleet" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    await expect(canvas.getByRole("heading", { name: "Admin" })).toBeVisible();
  },
};

export const Collapsed: Story = { args: { initiallyCollapsed: true } };

export const Toggle: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const nav = canvas.getByRole("navigation", { name: "Main" });
    const burger = canvas.getByRole("button", { name: "Collapse menu" });
    await expect(burger).toHaveAttribute("aria-expanded", "true");
    const wide = nav.getBoundingClientRect().width;
    await userEvent.click(burger);
    const expand = canvas.getByRole("button", { name: "Expand menu" });
    await expect(expand).toHaveAttribute("aria-expanded", "false");
    await expect(nav.getBoundingClientRect().width).toBeLessThan(wide);
    await expect(canvas.queryByRole("heading", { name: "Admin" })).toBeNull();
    await expect(canvas.getByRole("separator")).toBeInTheDocument();
    await expect(canvas.getByText("3")).toBeVisible();
    // Keyboard focus (not a programmatic focus()) opens the tooltip: burger → Fleet → Live map.
    await userEvent.tab();
    await userEvent.tab();
    await expect(canvas.getByRole("link", { name: "Live map" })).toHaveFocus();
    // The tooltip popup repeats the label outside the nav.
    await waitFor(() => expect(screen.getAllByText("Live map").length).toBeGreaterThan(1), {
      timeout: 3000,
    });
  },
};

const NARROW = { globals: { viewport: { value: "narrow", isRotated: false } } };

/** Below 768 px: full width, folded to the header row (F-02). */
export const Narrow: Story = {
  ...NARROW,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const burger = canvas.getByRole("button", { name: "Expand menu" });
    await expect(burger).toHaveAttribute("aria-expanded", "false");
    await expect(canvas.queryByRole("link", { name: "Fleet" })).toBeNull();
    // Enter unfolds it; labels stay visible and there are no tooltips.
    burger.focus();
    await userEvent.keyboard("{Enter}");
    await expect(canvas.getByRole("button", { name: "Collapse menu" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    await expect(canvas.getByText("Live map")).toBeVisible();
    await expect(canvas.getByRole("heading", { name: "Admin" })).toBeVisible();
    // Choosing a page folds it again.
    await userEvent.click(canvas.getByRole("link", { name: "Missions" }));
    await waitFor(() => expect(canvas.getByRole("button", { name: "Expand menu" })).toBeVisible());
    // Space toggles too.
    canvas.getByRole("button", { name: "Expand menu" }).focus();
    await userEvent.keyboard(" ");
    await expect(canvas.getByRole("link", { name: "Missions" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  },
};

/** Below 768 px, unfolded. */
export const NarrowUnfolded: Story = {
  ...NARROW,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: "Expand menu" }));
    await expect(canvas.getByRole("link", { name: "Fleet" })).toBeVisible();
  },
};
