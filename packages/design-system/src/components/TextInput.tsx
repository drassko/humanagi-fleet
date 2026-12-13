import { cn } from "../lib/cn";
import { fieldError } from "../reserved/tones";
import { CopyButton } from "./CopyButton";
import { useFieldControl } from "./FieldContext";
import { Input } from "./ui/input";

export interface TextInputProps {
  value: string;
  /** Without it, or with `copyable`, the input is read-only. */
  onValueChange?: (value: string) => void;
  placeholder?: string;
  /** Read-only with a Copy button (the invitation link). Not for secrets: use SecretField. */
  copyable?: boolean;
  type?: "text" | "email";
}

/** Shared by TextInput and SecretField: the control's box on bg-raised with a control border. */
export const inputClass =
  "h-control-md rounded-md border-hf-control bg-hf-raised px-3 text-body text-hf-primary";

/** A single-line text input; reads its label and state from the enclosing Field. */
export function TextInput({
  value,
  onValueChange,
  placeholder,
  copyable = false,
  type = "text",
}: TextInputProps) {
  const { props: control, invalid } = useFieldControl();
  const readOnly = copyable || onValueChange === undefined;
  const input = (
    <Input
      {...control}
      type={type}
      value={value}
      readOnly={readOnly}
      placeholder={placeholder}
      onChange={(event) => onValueChange?.(event.target.value)}
      className={cn(
        inputClass,
        copyable && "font-data text-data",
        invalid && fieldError.borderClass,
      )}
    />
  );
  if (!copyable) return input;
  return (
    <div className="flex items-center gap-2">
      {input}
      <CopyButton text={value} />
    </div>
  );
}
