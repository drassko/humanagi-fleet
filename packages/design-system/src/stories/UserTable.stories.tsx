import type { Meta, StoryObj } from "@storybook/react-vite";
import { UserPlus, Users } from "lucide-react";
import { useState } from "react";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";
import { DataTable, type Column } from "../components/DataTable";
import { Menu, type MenuItem } from "../components/Menu";
import { Tag } from "../components/Tag";
import { PEOPLE, REQUEST_ID, type Person } from "./fixtures/synthetic/people";

const PAGE_SIZE = 5;

function actions(person: Person): MenuItem[] {
  const items: MenuItem[] = [
    { type: "action", id: "edit", label: "Edit access", onSelect: () => undefined },
  ];
  if (person.state === "invited" || person.state === "expired")
    items.push({
      type: "action",
      id: "resend",
      label: "Resend invitation",
      onSelect: () => undefined,
    });
  if (person.state === "suspended")
    items.push({
      type: "action",
      id: "restore",
      label: "Restore access",
      onSelect: () => undefined,
    });
  else
    items.push({
      type: "action",
      id: "suspend",
      label: "Suspend",
      tone: "danger",
      onSelect: () => undefined,
    });
  return items;
}

const COLUMNS: Column<Person>[] = [
  { key: "name", header: "Name", cell: (p) => p.name },
  { key: "email", header: "Email", cell: (p) => p.email, mono: true },
  { key: "state", header: "State", cell: (p) => <Tag state={p.state} /> },
  { key: "access", header: "Role and scope", cell: (p) => `${p.role} · ${p.scope}` },
  {
    key: "actions",
    header: "Actions",
    align: "end",
    width: "5rem",
    cell: (p) => <Menu label={`Actions for ${p.name}`} items={actions(p)} />,
  },
];

const EMPTY = {
  icon: Users,
  title: "No users yet",
  description: "Invite people to give them access to this tenant.",
  action: { variant: "primary" as const, icon: UserPlus, children: "Invite a person" },
};

/** Users in a tenant (F-31): cursor pagination over a synthetic list. */
function UserTable({ state = "default" }: { state?: "default" | "empty" | "loading" | "error" }) {
  const [page, setPage] = useState(0);
  const rows = state === "empty" ? [] : PEOPLE.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
  return (
    <div className="flex w-full max-w-5xl flex-col gap-4">
      <h1 className="text-h1 text-hf-primary">Users and roles</h1>
      <DataTable
        columns={COLUMNS}
        rows={rows}
        getRowId={(p) => p.id}
        loading={state === "loading"}
        empty={EMPTY}
        {...(state === "error"
          ? {
              error: {
                title: "Users could not be loaded",
                detail: "Reload the page. If it keeps failing, send the request ID to support.",
                requestId: REQUEST_ID,
              },
            }
          : {})}
        pagination={{
          hasPrevious: page > 0,
          hasNext: (page + 1) * PAGE_SIZE < PEOPLE.length,
          onPrevious: () => setPage((p) => p - 1),
          onNext: () => setPage((p) => p + 1),
        }}
      />
    </div>
  );
}

const meta = { title: "Compositions/User table", component: UserTable } satisfies Meta<
  typeof UserTable
>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Paginated: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    // Keyboard: the first row's actions, then Next.
    await userEvent.tab();
    const firstMenu = canvas.getByRole("button", { name: "Actions for Ana Petrova" });
    await expect(firstMenu).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await waitFor(() =>
      expect(screen.getByRole("menuitem", { name: "Edit access" })).toHaveFocus(),
    );
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(firstMenu).toHaveFocus());
    canvas.getByRole("button", { name: "Next" }).focus();
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(canvas.getByText("Petar Jovanović")).toBeVisible());
    await expect(canvas.queryByText("Ana Petrova")).toBeNull();
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(canvas.getByText("David Mensah")).toBeVisible());
    await expect(canvas.getByRole("button", { name: "Next" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  },
};
export const Empty: Story = { args: { state: "empty" } };
export const Loading: Story = { args: { state: "loading" } };
export const Error: Story = { args: { state: "error" } };
export const RowMenuOpen: Story = {
  play: async ({ canvasElement }) => {
    await userEvent.click(
      within(canvasElement).getByRole("button", { name: "Actions for Jana Novak" }),
    );
    await waitFor(() =>
      expect(screen.getByRole("menuitem", { name: "Restore access" })).toBeVisible(),
    );
  },
};
