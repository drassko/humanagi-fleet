import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";
import { SITES } from "../stories/fixtures/synthetic/people";
import { Combobox } from "./Combobox";
import { Field } from "./Field";

const TIMEZONES = Intl.supportedValuesOf("timeZone").map((tz) => ({ value: tz, label: tz }));

function Single() {
  const [value, setValue] = useState<string | null>(null);
  return (
    <div className="w-80">
      <Field label="Timezone">
        <Combobox
          options={TIMEZONES}
          value={value}
          onValueChange={setValue}
          placeholder="Search timezones"
        />
      </Field>
      <output className="mt-2 block font-data text-data text-hf-secondary" aria-label="Chosen">
        {value ?? "none"}
      </output>
    </div>
  );
}

function Multiple() {
  const [value, setValue] = useState<string[] | "all">([]);
  return (
    <div className="w-96">
      <Field label="Sites">
        <Combobox
          multiple
          options={SITES}
          allOption={{ label: "All sites, including future sites" }}
          value={value}
          onValueChange={setValue}
          placeholder="Choose sites"
        />
      </Field>
      <output className="mt-2 block font-data text-data text-hf-secondary" aria-label="Chosen">
        {JSON.stringify(value)}
      </output>
    </div>
  );
}

const meta = { title: "Components/Combobox", component: Single } satisfies Meta<typeof Single>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const Open: Story = {
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole("combobox", { name: "Timezone" }));
    await waitFor(() => expect(screen.getByRole("listbox")).toBeVisible());
  },
};

export const FilterAndChoose: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const input = canvas.getByRole("combobox", { name: "Timezone" });
    await userEvent.click(input);
    await userEvent.keyboard("Ljubl");
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(1));
    await userEvent.keyboard("{ArrowDown}{Enter}");
    await waitFor(() =>
      expect(canvas.getByLabelText("Chosen")).toHaveTextContent("Europe/Ljubljana"),
    );
    await userEvent.keyboard("{ArrowDown}");
    await waitFor(() => expect(screen.getByRole("listbox")).toBeVisible());
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    await expect(input).toHaveFocus();
  },
};

export const MultipleOpen: Story = {
  render: () => <Multiple />,
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole("combobox", { name: "Sites" }));
    await waitFor(() => expect(screen.getByRole("listbox", { name: "Sites" })).toBeVisible());
  },
};

/**
 * Types `text`, waits until the list has filtered down to that one option, then
 * chooses it. Without the wait, a slow runner presses Enter on the previous
 * list's first option.
 */
/**
 * Types `text` until one option is left, then clicks it. A click, not
 * ArrowDown and Enter: keys sent while the popup is still opening could be
 * lost (a CI flake). Choosing by keyboard is the Filter And Choose story's.
 */
async function choose(text: string) {
  await userEvent.keyboard(text);
  await waitFor(async () => {
    const options = screen.getAllByRole("option");
    await expect(options).toHaveLength(1);
    await expect(options[0]?.textContent?.trim().startsWith(text)).toBe(true);
  });
  await userEvent.click(screen.getByRole("option"));
}

export const MultipleWithAll: Story = {
  render: () => <Multiple />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const input = canvas.getByRole("combobox", { name: "Sites" });
    await userEvent.click(input);
    await choose("Plant A");
    await waitFor(() => expect(canvas.getByLabelText("Chosen")).toHaveTextContent('["plant-a"]'));
    await userEvent.clear(input);
    await choose("Plant B");
    await waitFor(() =>
      expect(canvas.getByLabelText("Chosen")).toHaveTextContent('["plant-a","plant-b"]'),
    );
    await userEvent.clear(input);
    await userEvent.keyboard("{Backspace}");
    await waitFor(() => expect(canvas.getByLabelText("Chosen")).toHaveTextContent('["plant-a"]'));
    await choose("All sites");
    await waitFor(() => expect(canvas.getByLabelText("Chosen")).toHaveTextContent('"all"'));
    await expect(canvas.queryByText("Plant A")).toBeNull();
    await userEvent.clear(input);
    await choose("Plant B");
    await waitFor(() => expect(canvas.getByLabelText("Chosen")).toHaveTextContent('["plant-b"]'));
  },
};
