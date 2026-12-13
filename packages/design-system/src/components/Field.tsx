import { CircleAlert } from "lucide-react";
import { useId, type ReactElement } from "react";
import { cn } from "../lib/cn";
import { fieldError } from "../reserved/tones";
import { FieldContext, type FieldContextValue } from "./FieldContext";
import { Icon } from "./Icon";
import { Field as UiField, FieldLabel } from "./ui/field";

export interface FieldProps {
  /** Sentence case, shown above the control in label style. */
  label: string;
  /** Shown in the label after a middle dot: "Alarm level · °C" (CLAUDE.md §20.6). */
  unit?: string;
  /** Helper text under the control. */
  help?: string;
  /** Replaces the help text; marks the control invalid. */
  error?: string;
  required?: boolean;
  /** One control: TextInput, Select, Combobox or Checkbox. */
  children: ReactElement;
}

/** Label above, control, then help or error (Field.md). */
export function Field({ label, unit, help, error, required = false, children }: FieldProps) {
  const id = useId();
  const messageId = `${id}-message`;
  const hasMessage = error !== undefined || help !== undefined;
  const context: FieldContextValue = {
    id: `${id}-control`,
    labelId: `${id}-label`,
    describedBy: hasMessage ? messageId : undefined,
    invalid: error !== undefined,
    required,
  };
  return (
    <FieldContext.Provider value={context}>
      <UiField className="gap-2" data-invalid={error !== undefined || undefined}>
        <FieldLabel
          id={context.labelId}
          htmlFor={context.id}
          className="text-label text-hf-secondary"
        >
          {unit === undefined ? label : `${label} · ${unit}`}
          {required ? <span aria-hidden="true">*</span> : null}
        </FieldLabel>
        {children}
        {error !== undefined ? (
          <p
            id={messageId}
            className={cn("flex items-center gap-1 text-small", fieldError.textClass)}
          >
            <span className={fieldError.iconClass}>
              <Icon icon={CircleAlert} />
            </span>
            {error}
          </p>
        ) : help !== undefined ? (
          <p id={messageId} className="text-small text-hf-muted">
            {help}
          </p>
        ) : null}
      </UiField>
    </FieldContext.Provider>
  );
}
