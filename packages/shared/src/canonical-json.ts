/**
 * Canonical JSON (RFC 8785, the JSON Canonicalization Scheme): object keys
 * sorted at every level by UTF-16 code units, no insignificant white space,
 * strings escaped and numbers written the way `JSON.stringify` writes them
 * (which is RFC 8785's number form). Keys whose value is `undefined` are left
 * out, as `JSON.stringify` does.
 *
 * Moved from `services/api/src/routes/commands.ts` (F-11, item 7), which
 * hashes command revisions with it; F-11 hashes sensor descriptors with it.
 * NaN and ±Infinity are refused: `JSON.stringify` would write them as `null`,
 * so two different values would hash the same.
 */
export function canonicalJson(value: unknown): string {
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new RangeError(`canonicalJson: ${String(value)} is not a JSON number`);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
