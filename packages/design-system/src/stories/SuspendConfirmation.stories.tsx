import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";
import { Button } from "../components/Button";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { Tag } from "../components/Tag";

/** Suspend a person's membership (F-31). */
function SuspendConfirmation({ initiallyOpen = false }: { initiallyOpen?: boolean }) {
  const [open, setOpen] = useState(initiallyOpen);
  const [suspended, setSuspended] = useState(false);
  return (
    <div className="flex items-center gap-4">
      <span className="text-body-strong text-hf-primary">Ana Petrova</span>
      <Tag state={suspended ? "suspended" : "active"} />
      <Button variant="danger" onClick={() => setOpen(true)}>
        Suspend
      </Button>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        tone="danger"
        title="Suspend Ana Petrova?"
        consequence="Ana loses access to this tenant on her next request. Her other tenants are not affected."
        confirmLabel="Suspend Ana"
        onConfirm={() =>
          new Promise<void>((resolve) => setTimeout(() => (setSuspended(true), resolve()), 200))
        }
      />
    </div>
  );
}

const meta = {
  title: "Compositions/Suspend confirmation",
  component: SuspendConfirmation,
} satisfies Meta<typeof SuspendConfirmation>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Open: Story = { args: { initiallyOpen: true } };

export const ByKeyboard: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.tab();
    await expect(canvas.getByRole("button", { name: "Suspend" })).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    const dialog = await screen.findByRole("alertdialog", { name: "Suspend Ana Petrova?" });
    await waitFor(() =>
      expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus(),
    );
    await userEvent.tab();
    await expect(within(dialog).getByRole("button", { name: "Suspend Ana" })).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await expect(canvas.getByText("Suspended")).toBeVisible();
    await expect(canvas.getByRole("button", { name: "Suspend" })).toHaveFocus();
  },
};
