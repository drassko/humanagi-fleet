// Manifests on Ingest.Upload (F-12 §2, §4.5) through UploadStream, against the
// in-memory database and storage twins. Synthetic entries (CLAUDE.md §5.2).
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  entry,
  harness,
  KB,
  listed,
  manifest,
  payload,
  ROBOT,
  states,
  TENANT,
} from "../test/harness.js";

describe("UploadStream: manifests (§2, §4.5)", () => {
  it("accepts a manifest, stores it under manifests/1.json and deletes its staging", async () => {
    const h = harness();
    const run = await listed(h, { "capture-1": payload(10) });
    const stored = h.storage.keys(`t/${TENANT}/robots/${ROBOT}/runs/`);
    expect(stored.filter((k) => k.endsWith("/manifests/1.json"))).toHaveLength(1);
    expect(h.storage.keys(`t/${TENANT}/staging/`)).toEqual([]);
    expect(h.db.capture(run, "capture-1")?.state).toBe("listed");
  });

  it("answers a duplicate VERIFIED and stores nothing more", async () => {
    const h = harness();
    const run = randomUUID();
    const m = manifest(run, [entry("capture-1", payload(10))]);
    await h.upload(run, "manifest.a", m);
    const before = h.storage.objects.size;
    // The same bytes under another file_id: a duplicate.
    expect(states(await h.upload(run, "manifest.b", m))).toEqual(["VERIFIED"]);
    expect(h.storage.objects.size).toBe(before);
  });

  it.each([
    ["not JSON", Buffer.from("{nope")],
    ["another run", manifest(randomUUID(), [entry("capture-1", payload(4))])],
    ["a bad entry", manifest("RUN", [{ kind: "file", file_id: "x" }])],
  ])("refuses %s with MANIFEST_INVALID, recorded, nothing kept", async (_name, raw) => {
    const h = harness();
    const run = randomUUID();
    const body = Buffer.from(raw.toString().replace("RUN", run));
    expect(states(await h.upload(run, "manifest.x", body))).toEqual(["MANIFEST_INVALID"]);
    expect(h.db.refusals).toEqual([{ fileId: "manifest.x", reason: "MANIFEST_INVALID" }]);
    expect(h.storage.objects.size).toBe(0);
    expect(h.db.upload(run, "manifest.x")?.nextIndex).toBe(0);
  });

  it("refuses a changed entry with MANIFEST_CONFLICT and keeps nothing", async () => {
    const h = harness();
    const run = randomUUID();
    await h.upload(run, "manifest.a", manifest(run, [entry("capture-1", payload(10, 1))]));
    const before = h.storage.objects.size;
    const acks = await h.upload(
      run,
      "manifest.b",
      manifest(run, [entry("capture-1", payload(10, 2))]),
    );
    expect(states(acks)).toEqual(["MANIFEST_CONFLICT"]);
    expect(h.storage.objects.size).toBe(before);
  });

  it("refuses with SENSOR_NOT_ATTACHED without a kit, or for a slot the kit lacks", async () => {
    const h = harness();
    h.db.attached = false;
    const run = randomUUID();
    const m = manifest(run, [entry("capture-1", payload(10))]);
    expect(states(await h.upload(run, "manifest.a", m))).toEqual(["SENSOR_NOT_ATTACHED"]);
    h.db.attached = true;
    const other = randomUUID();
    const bad = manifest(other, [entry("capture-1", payload(10), "thermal")]);
    expect(states(await h.upload(other, "manifest.a", bad))).toEqual(["SENSOR_NOT_ATTACHED"]);
    expect(h.db.refusals.map((r) => r.reason)).toEqual([
      "SENSOR_NOT_ATTACHED",
      "SENSOR_NOT_ATTACHED",
    ]);
  });

  it("deletes the final object of a capture a lost entry declares", async () => {
    const h = harness();
    const data = payload(10 * KB);
    const run = await listed(h, { "capture-1": data });
    const key = h.db.capture(run, "capture-1")?.objectKey ?? "";
    // A complete object whose commit never happened (a crash after the PUT).
    await h.storage.put(key, data);
    const lostManifest = manifest(run, [
      entry("capture-1", data),
      { kind: "lost", file_id: "capture-1", reason: "Disk error (synthetic)" },
    ]);
    expect(states(await h.upload(run, "manifest.b", lostManifest))).toEqual(["VERIFIED"]);
    expect(h.storage.objects.has(key)).toBe(false);
  });
});
