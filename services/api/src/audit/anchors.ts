/**
 * Anchor files (F-05, Technical Plan §7): one JSON line per anchor run,
 * appended to anchors-YYYY-MM-DD.ndjson (UTC date). The runner reads the last
 * valid line to know where each chain was last anchored; the verifier compares
 * every line of the files the operator gives it.
 */
import { open, readdir, readFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

export const PLATFORM = "platform";
export type ChainKey = string; // "platform" or a tenant ID

/** One chain's entry in an anchor line; numbers as decimal strings, the hash as lowercase hex. */
export interface AnchorEntry {
  seq: string;
  hash: string;
  state: "ok" | "broken";
  /** The rolling sweep's position: rows up to here were re-verified in the current cycle. */
  swept: string;
}

export interface AnchorLine {
  at: string;
  platform: AnchorEntry;
  tenants: (AnchorEntry & { tenant_id: string })[];
  /** The last chain this run reached; the next run starts its new-row budget after it. */
  next?: string;
  /** The time of the last run that completed without errors. */
  last_success_at?: string;
}

/** Where a chain was anchored: the sequence number and the hash there. */
export interface AnchorPoint {
  chain: ChainKey;
  seq: bigint;
  hash: Buffer;
  /** The line number in its file, for reports. */
  line: number;
}

const ENTRY_KEYS = ["seq", "hash", "state", "swept"] as const;
const DIGITS = /^[0-9]+$/;
const HEX32 = /^[0-9a-f]{64}$/;

function isEntry(v: unknown): v is AnchorEntry {
  if (typeof v !== "object" || v === null) return false;
  const e = v as Record<string, unknown>;
  return (
    ENTRY_KEYS.every((k) => typeof e[k] === "string") &&
    DIGITS.test(e["seq"] as string) &&
    HEX32.test(e["hash"] as string) &&
    (e["state"] === "ok" || e["state"] === "broken") &&
    DIGITS.test(e["swept"] as string)
  );
}

/** Parses one line; null when it is not a complete, valid anchor line. */
export function parseAnchorLine(text: string): AnchorLine | null {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof v !== "object" || v === null) return null;
  const line = v as Record<string, unknown>;
  if (typeof line["at"] !== "string" || !isEntry(line["platform"])) return null;
  const tenants = line["tenants"];
  if (!Array.isArray(tenants)) return null;
  for (const t of tenants) {
    if (!isEntry(t) || typeof (t as { tenant_id?: unknown }).tenant_id !== "string") return null;
  }
  return line as unknown as AnchorLine;
}

/** The chains of a line as a map from chain key to entry. */
export function entriesOf(line: AnchorLine): Map<ChainKey, AnchorEntry> {
  const map = new Map<ChainKey, AnchorEntry>([[PLATFORM, line.platform]]);
  for (const { tenant_id, ...entry } of line.tenants) map.set(tenant_id, entry);
  return map;
}

export function pointsOf(line: AnchorLine, lineNo: number): AnchorPoint[] {
  return [...entriesOf(line)].map(([chain, e]) => ({
    chain,
    seq: BigInt(e.seq),
    hash: Buffer.from(e.hash, "hex"),
    line: lineNo,
  }));
}

export function anchorFileName(at: Date): string {
  return `anchors-${at.toISOString().slice(0, 10)}.ndjson`;
}

/** Reads a file line by line; unparseable lines come back as null with their number. */
export async function* readAnchorFile(
  path: string,
): AsyncGenerator<{ lineNo: number; line: AnchorLine | null }> {
  const rl = createInterface({ input: createReadStream(path, "utf8"), crlfDelay: Infinity });
  let lineNo = 0;
  for await (const text of rl) {
    lineNo += 1;
    if (text.trim() === "") continue;
    yield { lineNo, line: parseAnchorLine(text) };
  }
}

/**
 * The last valid line of the newest anchor file in `dir`, falling back to the
 * line before a torn last line, and to older files when the newest has none.
 * `skipped` counts unparseable lines met at the end. Null when there is none.
 */
export async function readLastAnchor(
  dir: string,
): Promise<{ line: AnchorLine; file: string; skipped: number } | null> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return null;
  }
  const files = names
    .filter((n) => /^anchors-\d{4}-\d{2}-\d{2}\.ndjson$/.test(n))
    .sort()
    .reverse();
  let skipped = 0;
  for (const name of files) {
    const lines = (await readFile(join(dir, name), "utf8")).split("\n");
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const text = lines[i] ?? "";
      if (text.trim() === "") continue;
      const line = parseAnchorLine(text);
      if (line !== null) return { line, file: name, skipped };
      skipped += 1;
    }
  }
  return null;
}

/**
 * Appends one line: opened for read and append, a newline first when the file
 * does not end in one (a torn earlier write), then one write and fsync.
 */
export async function appendAnchor(dir: string, line: AnchorLine, at: Date): Promise<string> {
  const path = join(dir, anchorFileName(at));
  const handle = await open(path, "a+", 0o640);
  try {
    const { size } = await handle.stat();
    let prefix = "";
    if (size > 0) {
      const last = Buffer.alloc(1);
      await handle.read(last, 0, 1, size - 1);
      if (last.toString("utf8") !== "\n") prefix = "\n";
    }
    await handle.write(`${prefix}${JSON.stringify(line)}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  return path;
}
