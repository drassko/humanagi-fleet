import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";
import { Button } from "../components/Button";
import { Combobox } from "../components/Combobox";
import { Field } from "../components/Field";
import { Notice } from "../components/Notice";
import { TextInput } from "../components/TextInput";

const TIMEZONES = Intl.supportedValuesOf("timeZone").map((tz) => ({ value: tz, label: tz }));

/** Create a site (F-39): name, timezone (≈ 400 IANA names) and address. */
function SiteForm() {
  const [name, setName] = useState("");
  const [timezone, setTimezone] = useState<string | null>(null);
  const [address, setAddress] = useState("");
  const [errors, setErrors] = useState<{ name?: string; timezone?: string }>({});
  const [saved, setSaved] = useState<string | null>(null);

  const save = () => {
    const next: { name?: string; timezone?: string } = {};
    if (name.trim() === "") next.name = "Enter a name for the site.";
    if (timezone === null) next.timezone = "Choose the site's timezone; times are shown in it.";
    setErrors(next);
    setSaved(Object.keys(next).length === 0 ? name : null);
  };

  return (
    <form
      className="flex w-96 flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
    >
      <h1 className="text-h2 text-hf-primary">Add a site</h1>
      {saved === null ? null : (
        <Notice tone="info" title={`${saved} saved`}>
          Robots, maps and routes can now be added to it.
        </Notice>
      )}
      <Field label="Name" required {...(errors.name === undefined ? {} : { error: errors.name })}>
        <TextInput value={name} onValueChange={setName} placeholder="Plant C" />
      </Field>
      <Field
        label="Timezone"
        required
        {...(errors.timezone === undefined
          ? { help: "Times on this site's screens and reports use it." }
          : { error: errors.timezone })}
      >
        <Combobox
          options={TIMEZONES}
          value={timezone}
          onValueChange={setTimezone}
          placeholder="Search timezones"
        />
      </Field>
      <Field label="Address">
        <TextInput value={address} onValueChange={setAddress} />
      </Field>
      <div className="flex justify-end">
        <Button variant="primary" type="submit">
          Add site
        </Button>
      </div>
    </form>
  );
}

const meta = { title: "Compositions/Site form", component: SiteForm } satisfies Meta<
  typeof SiteForm
>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const Errors: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: "Add site" }));
    await expect(canvas.getByRole("textbox", { name: /Name/ })).toHaveAccessibleDescription(
      "Enter a name for the site.",
    );
    await expect(canvas.getByRole("combobox", { name: /Timezone/ })).toHaveAttribute(
      "aria-invalid",
      "true",
    );
  },
};

export const ByKeyboard: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.tab();
    await userEvent.keyboard("Plant C");
    await userEvent.tab();
    await userEvent.keyboard("Ljubl");
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(1));
    await userEvent.keyboard("{ArrowDown}{Enter}");
    await waitFor(() =>
      expect(canvas.getByRole("combobox", { name: /Timezone/ })).toHaveValue("Europe/Ljubljana"),
    );
    await userEvent.tab();
    await userEvent.keyboard("Industrijska cesta 1");
    await userEvent.tab();
    await expect(canvas.getByRole("button", { name: "Add site" })).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(canvas.getByRole("status")).toHaveTextContent("Plant C saved"));
  },
};
