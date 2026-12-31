/**
 * Descriptor parameter rules shared by descriptor validation
 * (`@humanagi/sensor-schema`) and the POI capture settings checks (F-15d
 * design TP §4). Browser-safe. `acceptable`, `covered` and `escape` moved here
 * from sensor-schema's `validate.ts`, which re-exports them; shared cannot
 * import sensor-schema (sensor-schema depends on shared).
 */

export type ParamType = "number" | "integer" | "boolean" | "enum" | "string";

/** The parameter fields the value checks read (sensor-schema's `Param` satisfies it). */
export interface ParamSpec {
  type: ParamType;
  values?: string[];
  min?: number;
  max?: number;
  exclusiveMin?: number;
  exclusiveMax?: number;
  nullable?: boolean;
}

/** The value's type: the JSON type, an enum value in its list, null only when nullable. */
export function typeOk(p: ParamSpec, value: unknown): boolean {
  if (value === null) return p.nullable === true;
  switch (p.type) {
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "enum":
      return typeof value === "string" && (p.values ?? []).includes(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "number":
      return typeof value === "number";
  }
}

/** A number inside its bounds; any other value is in bounds. */
export function inBounds(p: ParamSpec, value: unknown): boolean {
  if (typeof value !== "number") return true;
  if (p.min !== undefined && value < p.min) return false;
  if (p.max !== undefined && value > p.max) return false;
  if (p.exclusiveMin !== undefined && value <= p.exclusiveMin) return false;
  if (p.exclusiveMax !== undefined && value >= p.exclusiveMax) return false;
  return true;
}

/** Both checks: what a descriptor default or a stored value must satisfy. */
export function acceptable(p: ParamSpec, value: unknown): boolean {
  return typeOk(p, value) && inBounds(p, value);
}

/**
 * The value the robot uses for an out-of-range number under `clamp`: the
 * inclusive bound it crossed, or null when it crossed an exclusive bound (no
 * value can be named) or is in bounds.
 */
export function clampValue(p: ParamSpec, value: number): number | null {
  if (p.min !== undefined && value < p.min) return p.min;
  if (p.max !== undefined && value > p.max) return p.max;
  return null;
}

/** True when `pointer` or one of its ancestors is listed. */
export function covered(unconfirmed: readonly string[], pointer: string): boolean {
  return unconfirmed.some((u) => pointer === u || pointer.startsWith(`${u}/`));
}

/** One JSON pointer segment (RFC 6901). */
export function escape(key: string): string {
  return key.replace(/~/g, "~0").replace(/\//g, "~1");
}
