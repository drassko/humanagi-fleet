// The robot's run manifest (F-12 §2, §11), checked against the shared
// comparison the platform runs (synthetic entries).
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  compareManifest,
  NO_ENTRIES,
  validateManifest,
  type FileEntry,
  type RunManifest,
  type StoredEntries,
} from "@humanagi/shared/manifest";
import { ManifestBuilder, manifestFileId, type ManifestFile } from "./manifest.js";

const RUN = "3b0e6a52-6f3c-4c55-9a39-1d6c2a6f8e10";

function file(id: string): Omit<FileEntry, "kind"> {
  return {
    file_id: id,
    slot: "visual",
    output: "image",
    poi: "1",
    task: null,
    captured_at: "2026-12-19T10:00:00.000Z",
    pose: null,
    size: 3,
    sha256: createHash("sha256").update(id).digest("hex"),
    metadata: {},
  };
}

const parse = (m: ManifestFile): RunManifest => {
  const checked = validateManifest(JSON.parse(new TextDecoder().decode(m.bytes)));
  if (!checked.ok) throw new Error(checked.message);
  return checked.manifest;
};

/** What the platform holds after accepting `manifest` on top of `stored`. */
function accept(stored: StoredEntries, manifest: RunManifest): StoredEntries {
  const outcome = compareManifest(stored, manifest);
  if (outcome.kind !== "append") throw new Error(`expected append, got ${outcome.kind}`);
  const files = new Map(stored.files);
  for (const f of outcome.files) files.set(f.file_id, { entry: f, state: "listed" });
  const lost = new Map(stored.lost);
  for (const l of outcome.lost) lost.set(l.file_id, l);
  const skips = new Map(stored.skips);
  for (const s of outcome.skips) skips.set(s.skip_id, s);
  return { final: stored.final || outcome.final, files, lost, skips };
}

describe("ManifestBuilder", () => {
  it("has nothing to send before its first entry", () => {
    expect(new ManifestBuilder(RUN).pending()).toBeUndefined();
  });

  it("names each manifest by its own SHA-256 and lists its files", () => {
    const b = new ManifestBuilder(RUN);
    b.addFile(file("capture-1"));
    const m = b.pending();
    expect(m).toBeDefined();
    if (!m) return;
    const hex = createHash("sha256").update(m.bytes).digest("hex");
    expect(m.fileId).toBe(`manifest.${hex.slice(0, 16)}`);
    expect(manifestFileId(m.bytes)).toBe(m.fileId);
    expect(m.lists).toEqual(["capture-1"]);
    expect(parse(m)).toMatchObject({ run_id: RUN, final: false });
  });

  it("is append-only: every manifest appends to the one before, as the platform compares", () => {
    const b = new ManifestBuilder(RUN);
    b.addFile(file("capture-1"));
    const first = b.pending();
    if (!first) throw new Error("no manifest");
    b.markAccepted(first);
    let stored = accept(NO_ENTRIES, parse(first));

    b.addFile(file("capture-2"));
    b.addSkip({ skip_id: "skip-1", poi: "2", task: null, slot: "visual", reason: "Door closed" });
    b.addLost("capture-1", "Disk error (synthetic)");
    const second = b.pending();
    if (!second) throw new Error("no manifest");
    expect(second.fileId).not.toBe(first.fileId);
    stored = accept(stored, parse(second));
    b.markAccepted(second);

    b.finish();
    const last = b.pending();
    if (!last) throw new Error("no manifest");
    expect(last.final).toBe(true);
    stored = accept(stored, parse(last));
    b.markAccepted(last);
    expect(stored.final).toBe(true);
    expect([...stored.files.keys()]).toEqual(["capture-1", "capture-2"]);
    expect(b.pending()).toBeUndefined();
  });

  it("has nothing new once its newest manifest is accepted, until asked to resend it", () => {
    const b = new ManifestBuilder(RUN);
    b.addFile(file("capture-1"));
    const m = b.pending();
    if (!m) throw new Error("no manifest");
    expect(b.isAccepted("capture-1")).toBe(false);
    b.markAccepted(m);
    expect(b.isAccepted("capture-1")).toBe(true);
    expect(b.pending()).toBeUndefined();
    b.resendNewest();
    expect(b.pending()?.fileId).toBe(m.fileId);
  });

  it("declares lost only a file of an accepted manifest", () => {
    const b = new ManifestBuilder(RUN);
    b.addFile(file("capture-1"));
    expect(() => b.addLost("capture-1", "gone")).toThrow(/not listed in an accepted manifest/);
  });

  it("refuses duplicate IDs and anything after final", () => {
    const b = new ManifestBuilder(RUN);
    b.addFile(file("capture-1"));
    expect(() => b.addFile(file("capture-1"))).toThrow(/already listed/);
    b.addSkip({ skip_id: "s", poi: null, task: null, slot: null, reason: "r" });
    expect(() =>
      b.addSkip({ skip_id: "s", poi: null, task: null, slot: null, reason: "r" }),
    ).toThrow(/already listed/);
    b.finish();
    expect(() => b.addFile(file("capture-2"))).toThrow(/final/);
  });

  it("refuses an invalid entry when it is added, so it never leaves the robot", () => {
    const b = new ManifestBuilder(RUN);
    expect(() => b.addFile({ ...file("capture-1"), slot: "Not A Slot" })).toThrow(
      /invalid entry at \/slot/,
    );
    expect(b.pending()).toBeUndefined();
  });
});
