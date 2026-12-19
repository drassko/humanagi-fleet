import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  compareManifest,
  MAX_FILE_ENTRIES_PER_RUN,
  NO_ENTRIES,
  validateManifest,
  type FileEntry,
  type LostEntry,
  type RunManifest,
  type SkippedEntry,
  type StoredEntries,
} from "./index.js";

const FIXTURES = new URL("./fixtures/synthetic/", import.meta.url);

function load(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`${name}.json`, FIXTURES), "utf8"));
}

function valid(name: string): RunManifest {
  const result = validateManifest(load(name));
  if (!result.ok) throw new Error(`${name}: ${result.pointer} ${result.message}`);
  return result.manifest;
}

/** What the platform holds after accepting `manifest`, with some files' states changed. */
function storedFrom(
  manifest: RunManifest,
  states: Record<string, "listed" | "verified" | "lost"> = {},
): StoredEntries {
  const files = new Map<string, { entry: FileEntry; state: "listed" | "verified" | "lost" }>();
  const lost = new Map<string, LostEntry>();
  const skips = new Map<string, SkippedEntry>();
  for (const entry of manifest.entries) {
    if (entry.kind === "file")
      files.set(entry.file_id, { entry, state: states[entry.file_id] ?? "listed" });
    else if (entry.kind === "lost") lost.set(entry.file_id, entry);
    else skips.set(entry.skip_id, entry);
  }
  for (const id of lost.keys()) {
    const file = files.get(id);
    if (file) files.set(id, { ...file, state: "lost" });
  }
  return { final: manifest.final, files, lost, skips };
}

function withEntries(
  base: RunManifest,
  entries: RunManifest["entries"],
  final = base.final,
): unknown {
  return { ...base, final, entries };
}

describe("validateManifest: the schema", () => {
  it("accepts every valid fixture", () => {
    for (const name of ["valid-first", "valid-append", "valid-final"]) {
      expect(validateManifest(load(name)).ok, name).toBe(true);
    }
  });

  it.each([
    ["an upper-case run_id", { run_id: "0C1D2E3F-4A5B-4C6D-8E7F-9A0B1C2D3E4F" }, "/run_id"],
    ["an unknown top-level field", { note: "x" }, ""],
    ["a wrong schema name", { schema: "humanagi.run-manifest.v2" }, "/schema"],
    ["no entries", { entries: [] }, "/entries"],
  ])("refuses %s", (_case, change, pointer) => {
    const result = validateManifest({ ...(load("valid-first") as object), ...change });
    expect(result).toMatchObject({ ok: false, pointer });
  });

  it.each([
    ["a leading dot", ".hidden"],
    ["the reserved manifest prefix", "manifest.abc"],
    ["a slash", "a/b"],
    ["65 characters", "a".repeat(65)],
  ])("refuses a file_id with %s", (_case, fileId) => {
    const first = valid("valid-first");
    const entry = { ...(first.entries[0] as FileEntry), file_id: fileId };
    expect(validateManifest(withEntries(first, [entry])).ok).toBe(false);
  });

  it("refuses an unknown field in an entry", () => {
    const first = valid("valid-first");
    const entry = { ...(first.entries[0] as FileEntry), colour: "red" };
    expect(validateManifest(withEntries(first, [entry])).ok).toBe(false);
  });

  it("requires a skip_id on a skipped entry", () => {
    const first = valid("valid-first");
    const skip = { kind: "skipped", poi: "poi-9", task: null, slot: null, reason: "Blocked" };
    expect(validateManifest(withEntries(first, [...first.entries, skip as never])).ok).toBe(false);
  });
});

describe("validateManifest: the code checks", () => {
  it("refuses metadata over 2 KiB", () => {
    expect(validateManifest(load("invalid-metadata"))).toMatchObject({
      ok: false,
      pointer: "/entries/0/metadata",
    });
  });

  it("refuses a file_id listed twice", () => {
    const first = valid("valid-first");
    const entry = first.entries[0] as FileEntry;
    expect(validateManifest(withEntries(first, [entry, entry]))).toMatchObject({
      ok: false,
      pointer: "/entries/1/file_id",
    });
  });

  it("leaves the run limit to compareManifest", () => {
    expect(validateManifest(withEntries(valid("valid-first"), tooMany())).ok).toBe(true);
  });
});

function tooMany(): FileEntry[] {
  const template = valid("valid-first").entries[0] as FileEntry;
  return Array.from({ length: MAX_FILE_ENTRIES_PER_RUN + 1 }, (_, i) => ({
    ...template,
    file_id: `img-${String(i + 1).padStart(4, "0")}`,
  }));
}

describe("compareManifest, in §2's row order", () => {
  const first = valid("valid-first");
  const append = valid("valid-append");
  const final = valid("valid-final");

  it("row 1: a manifest equal to what is stored is a duplicate", () => {
    expect(compareManifest(storedFrom(append), append)).toEqual({ kind: "duplicate" });
  });

  it("row 1: an older subset arriving late is a duplicate, even after final", () => {
    expect(compareManifest(storedFrom(final), first)).toEqual({ kind: "duplicate" });
  });

  it("row 1: a repeated identical lost entry is a duplicate", () => {
    expect(compareManifest(storedFrom(final), final)).toEqual({ kind: "duplicate" });
  });

  it("row 2: changing a stored entry is a conflict", () => {
    expect(compareManifest(storedFrom(append), valid("conflict-changed"))).toMatchObject({
      kind: "conflict",
      identity: "file:img-0001",
    });
  });

  it("row 2: a lost entry for a verified file is a conflict", () => {
    const stored = storedFrom(append, { "img-0001": "verified" });
    expect(compareManifest(stored, valid("conflict-lost-verified"))).toMatchObject({
      kind: "conflict",
      identity: "lost:img-0001",
    });
  });

  it("row 2: a lost entry for an unknown file is a conflict", () => {
    const lost = { kind: "lost" as const, file_id: "img-9999", reason: "Gone" };
    expect(
      compareManifest(storedFrom(first), { ...first, entries: [...first.entries, lost] }),
    ).toMatchObject({
      kind: "conflict",
      identity: "lost:img-9999",
    });
  });

  it("row 2: a lost entry for a file first listed in the same manifest is a conflict", () => {
    const fresh = { ...(first.entries[0] as FileEntry), file_id: "img-0100" };
    const lost = { kind: "lost" as const, file_id: "img-0100", reason: "Gone" };
    const incoming = { ...first, entries: [...first.entries, fresh, lost] };
    expect(compareManifest(storedFrom(first), incoming)).toMatchObject({ kind: "conflict" });
  });

  it("row 2: adding entries after final is a conflict", () => {
    const extra = { ...(first.entries[0] as FileEntry), file_id: "img-0200" };
    const incoming = { ...final, entries: [...final.entries, extra] };
    expect(compareManifest(storedFrom(final), incoming)).toMatchObject({
      kind: "conflict",
      why: "adds after final",
    });
  });

  it("row 2: omitting a stored entry while adding one is a conflict", () => {
    const extra = { ...(first.entries[0] as FileEntry), file_id: "img-0300" };
    const incoming = { ...append, entries: [append.entries[1] as FileEntry, extra] };
    expect(compareManifest(storedFrom(append), incoming)).toMatchObject({
      kind: "conflict",
      why: "omits a stored entry",
    });
  });

  it("row 3: passing 1,000 file entries in a run is too large", () => {
    expect(compareManifest(NO_ENTRIES, { ...first, entries: tooMany() })).toEqual({
      kind: "too_large",
    });
  });

  it("row 3: exactly 1,000 file entries is allowed", () => {
    const entries = tooMany().slice(0, MAX_FILE_ENTRIES_PER_RUN);
    expect(compareManifest(NO_ENTRIES, { ...first, entries })).toMatchObject({ kind: "append" });
  });

  it("row 5: a first manifest appends all its entries", () => {
    expect(compareManifest(NO_ENTRIES, first)).toEqual({
      kind: "append",
      files: first.entries,
      lost: [],
      skips: [],
      final: false,
    });
  });

  it("row 5: a superset appends only the new entries", () => {
    const outcome = compareManifest(storedFrom(first), append);
    expect(outcome).toMatchObject({ kind: "append", final: false });
    if (outcome.kind !== "append") return;
    expect(outcome.files.map((f) => f.file_id)).toEqual(["img-0002", "img-0003"]);
    expect(outcome.skips.map((s) => s.skip_id)).toEqual(["skip-poi-3"]);
  });

  it("row 5: the final manifest appends its lost entry and sets final", () => {
    const outcome = compareManifest(storedFrom(append), final);
    expect(outcome).toMatchObject({ kind: "append", final: true });
    if (outcome.kind !== "append") return;
    expect(outcome.lost.map((l) => l.file_id)).toEqual(["img-0003"]);
  });

  it("row 5: the same entries, now final, append nothing but final", () => {
    expect(compareManifest(storedFrom(append), { ...append, final: true })).toEqual({
      kind: "append",
      files: [],
      lost: [],
      skips: [],
      final: true,
    });
  });
});
