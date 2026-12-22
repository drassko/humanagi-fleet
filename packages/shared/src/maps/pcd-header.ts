/**
 * The PCD header reader the console runs before an upload (F-13 design §2
 * step 1). Browser-safe: no ajv, no Node imports. The worker checks the
 * stored file again in full (§3); this only refuses a wrong file early.
 */

export interface PcdHeader {
  points: number;
  /** Byte offset of the binary data. */
  dataOffset: number;
}

export type PcdHeaderResult = { ok: true; header: PcdHeader } | { ok: false; reason: string };

/** How many leading bytes hold the header, at most. */
export const PCD_HEADER_MAX_BYTES = 4096;

/** Reads the header from the first bytes of a file (at most PCD_HEADER_MAX_BYTES). */
export function readPcdHeader(bytes: Uint8Array): PcdHeaderResult {
  const text = new TextDecoder("latin1").decode(bytes.subarray(0, PCD_HEADER_MAX_BYTES));
  const fields = new Map<string, string>();
  let offset = 0;
  for (;;) {
    const end = text.indexOf("\n", offset);
    if (end < 0) return { ok: false, reason: "no DATA line in the first 4 KiB" };
    const line = text.slice(offset, end).trim();
    offset = end + 1;
    if (line === "" || line.startsWith("#")) continue;
    const space = line.indexOf(" ");
    const key = space < 0 ? line : line.slice(0, space);
    fields.set(key, space < 0 ? "" : line.slice(space + 1).trim());
    if (key === "DATA") break;
  }
  const expect: [string, string][] = [
    ["VERSION", "0.7"],
    ["FIELDS", "x y z"],
    ["SIZE", "4 4 4"],
    ["TYPE", "F F F"],
    ["COUNT", "1 1 1"],
    ["DATA", "binary"],
  ];
  for (const [key, value] of expect) {
    const got = fields.get(key);
    if (got !== value)
      return { ok: false, reason: `${key} is ${got ?? "missing"}, expected ${value}` };
  }
  const width = Number(fields.get("WIDTH"));
  const height = Number(fields.get("HEIGHT"));
  const points = Number(fields.get("POINTS"));
  if (!Number.isInteger(points) || points < 1)
    return { ok: false, reason: "POINTS is not a positive integer" };
  if (width * height !== points) return { ok: false, reason: "POINTS is not WIDTH × HEIGHT" };
  return { ok: true, header: { points, dataOffset: offset } };
}

/** The file size a header promises: header bytes plus 12 bytes per point. */
export function expectedPcdSize(header: PcdHeader): number {
  return header.dataOffset + header.points * 12;
}
