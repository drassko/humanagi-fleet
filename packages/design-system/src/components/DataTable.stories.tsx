import type { Meta, StoryObj } from "@storybook/react-vite";
import { UserPlus, Users } from "lucide-react";
import { expect, fn, userEvent, within } from "storybook/test";
import { PEOPLE, REQUEST_ID, type Person } from "../stories/fixtures/synthetic/people";
import { DataTable, type Column } from "./DataTable";
import { Tag } from "./Tag";

const COLUMNS: Column<Person>[] = [
  { key: "name", header: "Name", cell: (p) => p.name },
  { key: "email", header: "Email", cell: (p) => p.email, mono: true },
  { key: "state", header: "State", cell: (p) => <Tag state={p.state} /> },
  { key: "role", header: "Role and scope", cell: (p) => `${p.role} · ${p.scope}` },
];

const EMPTY = {
  icon: Users,
  title: "No users yet",
  description: "Invite people to give them access to this tenant.",
  action: {
    variant: "primary" as const,
    icon: UserPlus,
    children: "Invite a person",
    onClick: fn(),
  },
};

const meta = {
  title: "Components/DataTable",
  component: DataTable<Person>,
  args: {
    columns: COLUMNS,
    rows: PEOPLE,
    getRowId: (p: Person) => p.id,
    empty: EMPTY,
    pagination: { hasPrevious: false, hasNext: true, onPrevious: fn(), onNext: fn() },
  },
} satisfies Meta<typeof DataTable<Person>>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement);
    const previous = canvas.getByRole("button", { name: "Previous" });
    await expect(previous).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(previous);
    await expect(args.pagination?.onPrevious).not.toHaveBeenCalled();
    await userEvent.click(canvas.getByRole("button", { name: "Next" }));
    await expect(args.pagination?.onNext).toHaveBeenCalled();
  },
};
export const Loading: Story = {
  args: { loading: true },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole("table")).toHaveAttribute("aria-busy", "true");
  },
};
export const Empty: Story = { args: { rows: [] } };
export const Error: Story = {
  args: {
    error: {
      title: "Users could not be loaded",
      detail: "Reload the page. If it keeps failing, send the request ID to support.",
      requestId: REQUEST_ID,
    },
  },
};
