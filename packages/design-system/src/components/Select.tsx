import { cn } from "../lib/cn";
import { fieldError } from "../reserved/tones";
import { useFieldControl } from "./FieldContext";
import {
  Select as UiSelect,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "./ui/select";

/** One choice in a Select, Combobox or Menu radio group. */
export interface Option {
  value: string;
  label: string;
  description?: string;
}

export interface SelectProps {
  options: Option[];
  value: string | null;
  onValueChange: (value: string) => void;
  placeholder?: string;
}

/** A short fixed list (≤ 10 options) with keyboard and typeahead; longer lists use Combobox. */
export function Select({ options, value, onValueChange, placeholder }: SelectProps) {
  const { props: control, invalid } = useFieldControl();
  return (
    <UiSelect
      items={options}
      value={value}
      onValueChange={(next) => {
        if (typeof next === "string") onValueChange(next);
      }}
    >
      <SelectTrigger
        {...control}
        className={cn(
          "h-control-md w-full rounded-md bg-hf-raised data-[size=default]:h-control-md",
          invalid && fieldError.borderClass,
        )}
      >
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent>
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value} label={option.label}>
            <span className="flex flex-col">
              <span>{option.label}</span>
              {option.description === undefined ? null : (
                <span className="text-small text-hf-muted">{option.description}</span>
              )}
            </span>
          </SelectItem>
        ))}
      </SelectContent>
    </UiSelect>
  );
}
