import { Field } from "./Field";
import { useFieldControl } from "./FieldContext";
import { CopyButton } from "./CopyButton";
import { inputClass } from "./TextInput";
import { Input } from "./ui/input";

export interface SecretFieldProps {
  label: string;
  /** Kept only in props: never logged, stored or put in a URL (rule 15). */
  value: string;
  onCopy?: () => void;
}

function SecretValue({ value, onCopy }: { value: string; onCopy?: () => void }) {
  const { props: control } = useFieldControl();
  return (
    <div className="flex items-center gap-2">
      <Input
        {...control}
        value={value}
        readOnly
        autoComplete="off"
        spellCheck={false}
        className={`${inputClass} font-data text-data`}
      />
      {onCopy === undefined ? (
        <CopyButton text={value} />
      ) : (
        <CopyButton text={value} onCopy={onCopy} />
      )}
    </div>
  );
}

/** A secret shown once after creation (the invitation's one-time code; API keys later). */
export function SecretField({ label, value, onCopy }: SecretFieldProps) {
  return (
    <Field label={label} help="Shown once. Copy it now; it cannot be shown again.">
      {onCopy === undefined ? (
        <SecretValue value={value} />
      ) : (
        <SecretValue value={value} onCopy={onCopy} />
      )}
    </Field>
  );
}
