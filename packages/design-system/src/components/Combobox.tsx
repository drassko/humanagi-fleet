import { useMemo } from "react";
import { cn } from "../lib/cn";
import { fieldError } from "../reserved/tones";
import { useFieldControl } from "./FieldContext";
import type { Option } from "./Select";
import {
  Combobox as UiCombobox,
  ComboboxChip,
  ComboboxChips,
  ComboboxChipsInput,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxValue,
  useComboboxAnchor,
} from "./ui/combobox";

interface CommonProps {
  options: Option[];
  placeholder?: string;
  /** Shown when the typed text matches nothing. "No matches" by default. */
  emptyText?: string;
}

export type ComboboxProps = CommonProps &
  (
    | {
        multiple?: false;
        value: string | null;
        onValueChange: (value: string | null) => void;
        allOption?: never;
      }
    | {
        multiple: true;
        /** An option that stands for every item, including future ones: the value becomes "all". */
        allOption?: { label: string };
        value: string[] | "all";
        onValueChange: (value: string[] | "all") => void;
      }
  );

// The all option's item value; never a real option value.
const ALL = "\u0000all";

/** A long list that filters as you type; with `multiple`, chosen items show as removable chips. */
export function Combobox(props: ComboboxProps) {
  const { options, placeholder, emptyText = "No matches" } = props;
  const { props: control, invalid } = useFieldControl();
  const anchor = useComboboxAnchor();
  const allLabel = props.multiple === true ? props.allOption?.label : undefined;
  const labels = useMemo(() => {
    const map = new Map(options.map((option) => [option.value, option.label]));
    if (allLabel !== undefined) map.set(ALL, allLabel);
    return map;
  }, [options, allLabel]);
  const labelOf = (value: string) => labels.get(value) ?? value;
  const items = [...(allLabel === undefined ? [] : [ALL]), ...options.map((o) => o.value)];
  const boxClass = cn(
    "w-full rounded-md border-hf-control bg-hf-raised",
    invalid && fieldError.borderClass,
  );

  const list = (
    <>
      <ComboboxEmpty>{emptyText}</ComboboxEmpty>
      {/* The open list is named by the Field's label, like the input. */}
      <ComboboxList aria-labelledby={control["aria-labelledby"]}>
        {(item: string) => (
          <ComboboxItem key={item} value={item}>
            {labelOf(item)}
          </ComboboxItem>
        )}
      </ComboboxList>
    </>
  );

  if (props.multiple !== true) {
    return (
      <UiCombobox
        items={items}
        value={props.value}
        onValueChange={(next: string | null) => props.onValueChange(next)}
        itemToStringLabel={labelOf}
      >
        {/* No chevron button: it would be a second, unnamed tab stop; the input opens the list. */}
        <ComboboxInput
          {...control}
          showTrigger={false}
          placeholder={placeholder}
          className={cn("h-control-md", boxClass)}
        />
        <ComboboxContent>{list}</ComboboxContent>
      </UiCombobox>
    );
  }

  const { value, onValueChange } = props;
  const selected = value === "all" ? [ALL] : value;
  const change = (next: string[]) => {
    // Choosing the all option clears the chips; choosing an item while "all" is set replaces it.
    if (value !== "all" && next.includes(ALL)) onValueChange("all");
    else onValueChange(next.filter((v) => v !== ALL));
  };
  return (
    <UiCombobox
      multiple
      items={items}
      value={selected}
      onValueChange={change}
      itemToStringLabel={labelOf}
    >
      <ComboboxChips ref={anchor} className={cn("min-h-control-md", boxClass)}>
        <ComboboxValue>
          {(values: string[]) => (
            <>
              {values.map((v) => (
                <ComboboxChip key={v} removeLabel={`Remove ${labelOf(v)}`}>
                  {labelOf(v)}
                </ComboboxChip>
              ))}
              <ComboboxChipsInput
                {...control}
                placeholder={values.length === 0 ? placeholder : undefined}
              />
            </>
          )}
        </ComboboxValue>
      </ComboboxChips>
      <ComboboxContent anchor={anchor}>{list}</ComboboxContent>
    </UiCombobox>
  );
}
