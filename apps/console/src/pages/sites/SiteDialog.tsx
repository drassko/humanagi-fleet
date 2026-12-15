import { Button, Combobox, Dialog, Field, Notice, TextInput } from "@humanagi/design-system";
import { useState } from "react";
import { refusalText, ApiError, type Site } from "../people-api";

const TIMEZONES = [...Intl.supportedValuesOf("timeZone"), "UTC"]
  .filter((tz, i, all) => all.indexOf(tz) === i)
  .map((tz) => ({ value: tz, label: tz }));

/** Add or edit a site (F-31 §10): name, IANA timezone, optional address. */
export function SiteDialog({
  site,
  open,
  onOpenChange,
  onSave,
}: {
  /** Null to add a site. */
  site: Site | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (values: { name: string; timezone: string; address: string | null }) => Promise<void>;
}) {
  const [name, setName] = useState(site?.name ?? "");
  const [timezone, setTimezone] = useState<string | null>(site?.timezone ?? null);
  const [address, setAddress] = useState(site?.address ?? "");
  const [errors, setErrors] = useState<{ name?: string; timezone?: string }>({});
  const [failure, setFailure] = useState<unknown>(null);
  const [saving, setSaving] = useState(false);

  const save = async () => {
    const next: { name?: string; timezone?: string } = {};
    if (name.trim() === "") next.name = "Enter a name for the site.";
    if (timezone === null) next.timezone = "Choose the site's timezone; times are shown in it.";
    setErrors(next);
    if (Object.keys(next).length > 0 || timezone === null) return;
    setSaving(true);
    setFailure(null);
    try {
      await onSave({
        name: name.trim(),
        timezone,
        address: address.trim() === "" ? null : address.trim(),
      });
      onOpenChange(false);
    } catch (err) {
      setFailure(err);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      dismissible={!saving}
      title={site === null ? "Add a site" : `Edit ${site.name}`}
      footer={
        <>
          <Button onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button variant="primary" loading={saving} onClick={() => void save()}>
            {site === null ? "Add site" : "Save site"}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {failure === null ? null : (
          <Notice
            tone="error"
            title="Site not saved"
            {...(failure instanceof ApiError && failure.requestId !== undefined
              ? { requestId: failure.requestId }
              : {})}
          >
            {refusalText(failure)}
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
      </div>
    </Dialog>
  );
}
