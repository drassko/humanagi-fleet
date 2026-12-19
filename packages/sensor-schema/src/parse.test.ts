import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DescriptorParseError, MAX_DESCRIPTOR_DEPTH, parseDescriptor } from "./parse.js";

const FIXTURES = fileURLToPath(new URL("../fixtures/synthetic/", import.meta.url));
const read = (name: string) => readFileSync(`${FIXTURES}${name}`, "utf8");

interface Expected {
  stage: "parse" | "validate";
  message?: string;
  pointer?: string;
}
const expectedOf = (name: string) => JSON.parse(read(name)) as Expected;

function parseError(text: string): string {
  try {
    parseDescriptor(text);
  } catch (err) {
    expect(err).toBeInstanceOf(DescriptorParseError);
    return (err as Error).message;
  }
  throw new Error("expected a parse error");
}

describe("parseDescriptor", () => {
  const cases = readdirSync(FIXTURES)
    .filter((f) => f.endsWith(".expected.json"))
    .map((f) => ({ name: f.replace(".expected.json", ""), expected: expectedOf(f) }))
    .filter((c) => c.expected.stage === "parse" && !["too-large", "too-deep"].includes(c.name));

  it.each(cases)("refuses $name", ({ name, expected }) => {
    expect(parseError(read(`${name}.yaml`))).toContain(expected.message);
  });

  it("refuses a file over 64 KiB", () => {
    const expected = expectedOf("too-large.expected.json");
    expect(parseError(`kind: SensorType\nnote: "${"x".repeat(64 * 1024)}"\n`)).toContain(
      expected.message,
    );
  });

  it("refuses nesting deeper than 16 levels", () => {
    const expected = expectedOf("too-deep.expected.json");
    let deep: unknown = 1;
    for (let i = 0; i <= MAX_DESCRIPTOR_DEPTH; i++) deep = { a: deep };
    expect(parseError(JSON.stringify(deep))).toContain(expected.message);
  });

  it("refuses a custom tag", () => {
    expect(parseError("kind: !thing SensorType\n")).toMatch(/tag/i);
  });

  it("refuses a duplicate key in JSON", () => {
    expect(parseError('{"id":"a.b","id":"a.c"}')).toMatch(/unique/i);
  });

  it("reads YAML and JSON to the same value", () => {
    expect(parseDescriptor('version: "1.0"\nrange: 0-250\nmax: 1.0\n')).toEqual(
      parseDescriptor('{"version":"1.0","range":"0-250","max":1}'),
    );
  });
});
