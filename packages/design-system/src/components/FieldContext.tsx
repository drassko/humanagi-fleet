import { createContext, useContext } from "react";

/** What a Field tells the control inside it (F-01): its id, label, description and state. */
export interface FieldContextValue {
  id: string;
  labelId: string;
  describedBy: string | undefined;
  invalid: boolean;
  required: boolean;
}

export const FieldContext = createContext<FieldContextValue | null>(null);

/** The attributes a control spreads to join its Field: label, description, invalid and required state. */
export interface FieldControlProps {
  id?: string;
  "aria-labelledby"?: string;
  "aria-describedby"?: string;
  "aria-invalid"?: true;
  "aria-required"?: true;
}

/** Reads the enclosing Field; outside a Field it returns no attributes. */
export function useFieldControl(): { props: FieldControlProps; invalid: boolean } {
  const field = useContext(FieldContext);
  if (field === null) return { props: {}, invalid: false };
  const props: FieldControlProps = { id: field.id, "aria-labelledby": field.labelId };
  if (field.describedBy !== undefined) props["aria-describedby"] = field.describedBy;
  if (field.invalid) props["aria-invalid"] = true;
  if (field.required) props["aria-required"] = true;
  return { props, invalid: field.invalid };
}
