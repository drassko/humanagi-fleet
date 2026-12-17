/**
 * Opaque list cursors (F-31, shared from F-07): base64url of the last row's
 * sort key (a name) and ID, so lists page by `(name, id)`.
 */
import { ProblemError } from "../plugins/problem.js";

export function encodeCursor(name: string, id: string): string {
  return Buffer.from(JSON.stringify([name, id])).toString("base64url");
}

export function decodeCursor(cursor: string): [string, string] {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (
      Array.isArray(value) &&
      value.length === 2 &&
      typeof value[0] === "string" &&
      typeof value[1] === "string" &&
      /^[0-9a-f-]{36}$/i.test(value[1])
    ) {
      return [value[0], value[1]];
    }
  } catch {
    // Answered below.
  }
  throw new ProblemError("validation", "cursor is not valid");
}
