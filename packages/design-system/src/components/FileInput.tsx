import { FileUp } from "lucide-react";
import { useId, type ChangeEvent } from "react";
import { cn } from "../lib/cn";
import { fieldError } from "../reserved/tones";
import { useFieldControl } from "./FieldContext";
import { Icon } from "./Icon";

export interface FileInputProps {
  /** The chosen file, or null. */
  value: File | null;
  onValueChange: (file: File | null) => void;
  /** File types the picker offers, as the `accept` attribute: ".pcd", "application/json". */
  accept?: string;
  /** The trigger's label: a verb, "Choose point cloud". */
  chooseLabel?: string;
  /** Shown when nothing is chosen. */
  placeholder?: string;
}

/** Bytes in the units a person reads: "3.7 MB". */
export function fileSizeText(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  const units = ["kB", "MB", "GB"];
  let value = bytes / 1000;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}

// The trigger looks like a secondary Button (CLAUDE.md §20.6): bg-raised,
// border-control, text-primary; its focus ring follows the native input.
const triggerClass =
  "inline-flex h-control-md shrink-0 cursor-pointer items-center gap-2 rounded-lg border border-hf-control bg-hf-raised px-4 text-body font-semibold text-hf-primary hover:bg-hf-overlay peer-focus-visible:ring-2 peer-focus-visible:ring-hf-focus peer-focus-visible:ring-offset-2 peer-focus-visible:ring-offset-hf-canvas";

/**
 * Chooses one local file; reads its label and state from the enclosing Field.
 * The native input stays in the page (visually hidden), so the keyboard,
 * screen readers and the browser's file picker work as usual; the trigger
 * is its label.
 */
export function FileInput({
  value,
  onValueChange,
  accept,
  chooseLabel = "Choose file",
  placeholder = "No file chosen",
}: FileInputProps) {
  const { props: control, invalid } = useFieldControl();
  const fallbackId = useId();
  const id = control.id ?? fallbackId;
  const chosenId = `${id}-chosen`;
  const describedBy = [control["aria-describedby"], chosenId].filter(Boolean).join(" ");
  const onChange = (event: ChangeEvent<HTMLInputElement>) => {
    onValueChange(event.target.files?.[0] ?? null);
  };
  return (
    <div className="flex min-w-0 items-center gap-3">
      <input
        {...control}
        id={id}
        type="file"
        aria-describedby={describedBy}
        {...(accept === undefined ? {} : { accept })}
        onChange={onChange}
        className="peer sr-only"
      />
      <label htmlFor={id} className={cn(triggerClass, invalid && fieldError.borderClass)}>
        <Icon icon={FileUp} />
        {chooseLabel}
      </label>
      <span id={chosenId} className="min-w-0 truncate text-small text-hf-secondary">
        {value === null ? (
          placeholder
        ) : (
          <>
            <span className="font-data text-data text-hf-primary">{value.name}</span>
            {` · ${fileSizeText(value.size)}`}
          </>
        )}
      </span>
    </div>
  );
}
