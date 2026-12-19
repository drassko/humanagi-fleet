import { describe, expect, it } from "vitest";
import { descriptorSha256 } from "./hash.js";
import { parseDescriptor } from "./parse.js";

describe("descriptorSha256", () => {
  it("hashes the YAML and JSON forms of one descriptor the same", async () => {
    const yaml =
      'kind: SensorType\nid: synthetic.camera\nversion: "1.0"\nlimits: { max: 1.0, min: 0 }\n';
    const json =
      '{"limits":{"min":0,"max":1},"version":"1.0","id":"synthetic.camera","kind":"SensorType"}';
    const a = await descriptorSha256(parseDescriptor(yaml));
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(await descriptorSha256(parseDescriptor(json))).toBe(a);
  });

  it("changes with the content", async () => {
    expect(await descriptorSha256({ a: 1 })).not.toBe(await descriptorSha256({ a: 2 }));
  });
});
