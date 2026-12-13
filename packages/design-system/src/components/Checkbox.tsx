import { cn } from "../lib/cn";
import { fieldError } from "../reserved/tones";
import { useFieldControl } from "./FieldContext";
import { Checkbox as UiCheckbox } from "./ui/checkbox";

export interface CheckboxProps {
  checked: boolean;
  /** Shown as mixed (a dash), for a "select all" box over a partly selected list. */
  indeterminate?: boolean;
  onCheckedChange: (checked: boolean) => void;
  /** Needed when the checkbox is not inside a Field (for example in a table row). */
  "aria-label"?: string;
}

/** A checkbox; inside a Field it takes the Field's label. */
export function Checkbox({
  checked,
  indeterminate = false,
  onCheckedChange,
  ...rest
}: CheckboxProps) {
  const { props: control, invalid } = useFieldControl();
  return (
    <UiCheckbox
      {...control}
      aria-label={rest["aria-label"]}
      checked={checked}
      indeterminate={indeterminate}
      onCheckedChange={(next) => onCheckedChange(next)}
      className={cn(
        "size-4 rounded-sm data-indeterminate:border-hf-accent data-indeterminate:bg-hf-accent data-indeterminate:text-hf-on-accent",
        invalid && fieldError.borderClass,
      )}
    />
  );
}
