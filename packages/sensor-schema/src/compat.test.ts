import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { compareVersions, planImport } from "./compat.js";
import { descriptorSha256 } from "./hash.js";
import { parseDescriptor } from "./parse.js";
import { majorMinor, type Descriptor, type StoredDescriptor } from "./types.js";
import { validateDescriptor } from "./validate.js";

const FIXTURES = fileURLToPath(new URL("../fixtures/synthetic/", import.meta.url));
const read = (name: string) => readFileSync(`${FIXTURES}${name}`, "utf8");

function load(name: string): Descriptor {
  const doc = parseDescriptor(read(name));
  const result = validateDescriptor(doc);
  expect(result.errors).toEqual([]);
  return doc as Descriptor;
}

async function stored(
  d: Descriptor,
  origin: "release" | "operator" = "release",
): Promise<StoredDescriptor> {
  const { major, minor } = majorMinor(d.version);
  return {
    id: d.id,
    version: d.version,
    major,
    minor,
    sha256: await descriptorSha256(d),
    origin,
    body: d,
  };
}

describe("compareVersions", () => {
  const cases = readdirSync(FIXTURES)
    .filter((f) => f.endsWith(".incoming.yaml"))
    .map((f) => f.replace(".incoming.yaml", ""));

  it.each(cases)("%s", async (name) => {
    const expected = JSON.parse(read(`${name}.expected.json`)) as { result: string };
    const before: StoredDescriptor[] = [];
    for (const suffix of ["stored", "stored2"]) {
      if (existsSync(`${FIXTURES}${name}.${suffix}.yaml`))
        before.push(await stored(load(`${name}.${suffix}.yaml`)));
    }
    const incoming = load(`${name}.incoming.yaml`);
    const { result, reasons } = compareVersions(before, incoming, await descriptorSha256(incoming));
    expect(result, reasons.join("; ")).toBe(expected.result);
    if (result === "needs-major" || result === "conflict" || result === "out-of-order") {
      expect(reasons.length).toBeGreaterThan(0);
    }
  });

  it("names a second POI action as needing a new major (F-15d, F15d-D10)", async () => {
    const before = [await stored(load("second-poi-action.stored.yaml"))];
    const incoming = load("second-poi-action.incoming.yaml");
    const { reasons } = compareVersions(before, incoming, await descriptorSha256(incoming));
    expect(reasons).toEqual(["/actions/1: a second POI action needs a new major"]);
  });

  it("refuses marking an existing output unconfirmed, even when reordered (F-12, RD9)", async () => {
    for (const name of ["newly-unconfirmed-existing", "reordered-unconfirmed-existing"]) {
      const before = [await stored(load(`${name}.stored.yaml`))];
      const incoming = load(`${name}.incoming.yaml`);
      const { reasons } = compareVersions(before, incoming, await descriptorSha256(incoming));
      expect(reasons, name).toEqual([
        `${name === "newly-unconfirmed-existing" ? "/outputs/0" : "/outputs/1"} becomes unconfirmed`,
      ]);
    }
  });

  it("names the change that needs a major version", async () => {
    const before = [await stored(load("narrowing.stored.yaml"))];
    const incoming = load("narrowing.incoming.yaml");
    const { reasons } = compareVersions(before, incoming, await descriptorSha256(incoming));
    expect(reasons).toEqual(["/actions/0/params/gain/min changes from 0 to 0.5"]);
  });
});

describe("planImport", () => {
  const kit = (): Descriptor => load("adds-robot-model.stored.yaml");
  const camera = (): Descriptor => load("same.stored.yaml");

  it("stores a platform type whose sensor type is in the same batch", async () => {
    const plan = await planImport([], [kit(), camera()], "release");
    expect(plan.refused).toEqual([]);
    expect(plan.store.map((s) => s.descriptor.id)).toEqual(["synthetic.camera", "synthetic.kit"]);
  });

  it("refuses a platform type whose sensor type is unknown", async () => {
    const plan = await planImport([], [kit()], "release");
    expect(plan.refused).toEqual([
      {
        id: "synthetic.kit",
        version: "1.0",
        code: "unknown-type",
        reasons: ["main: synthetic.camera@1"],
      },
    ]);
  });

  it("reports unchanged versions", async () => {
    const plan = await planImport([await stored(camera())], [camera()], "release");
    expect(plan.store).toEqual([]);
    expect(plan.unchanged.map((d) => d.id)).toEqual(["synthetic.camera"]);
  });

  it("refuses every file of an ID the batch holds more than once", async () => {
    const plan = await planImport([], [camera(), { ...camera(), version: "1.1" }], "release");
    expect(plan.store).toEqual([]);
    expect(plan.refused.map((r) => [r.version, r.code])).toEqual([
      ["1.0", "descriptor-invalid"],
      ["1.1", "descriptor-invalid"],
    ]);
  });

  it("refuses an operator ID without the local. prefix, and a release ID with it", async () => {
    const operator = await planImport([], [camera()], "operator");
    expect(operator.refused[0]?.code).toBe("descriptor-id-not-local");
    const local: Descriptor = { ...camera(), id: "local.synthetic-camera" };
    expect((await planImport([], [local], "operator")).store).toHaveLength(1);
    expect((await planImport([], [local], "release")).refused[0]?.code).toBe(
      "descriptor-id-not-local",
    );
  });
});
