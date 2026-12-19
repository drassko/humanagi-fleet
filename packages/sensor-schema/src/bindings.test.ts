import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { LAUNCH_DESCRIPTORS_DIR, loadDescriptorDir } from "./node.js";
import { parseDescriptor } from "./parse.js";
import { majorMinor, type Descriptor } from "./types.js";

const BINDINGS = fileURLToPath(new URL("../legacy-bindings.json", import.meta.url));

describe("legacy-bindings.json", () => {
  it("names a launch sensor type and major for every key", async () => {
    const { bindings } = JSON.parse(readFileSync(BINDINGS, "utf8")) as {
      bindings: Record<string, string>;
    };
    const types = (await loadDescriptorDir(LAUNCH_DESCRIPTORS_DIR))
      .map(({ text }) => parseDescriptor(text) as Descriptor)
      .filter((d) => d.kind === "SensorType")
      .map((d) => `${d.id}@${majorMinor(d.version).major}`);
    expect(Object.keys(bindings).length).toBeGreaterThan(0);
    for (const key of Object.keys(bindings)) expect(types, key).toContain(key);
  });
});
