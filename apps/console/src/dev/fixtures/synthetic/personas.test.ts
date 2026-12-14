import { MeResponseSchema } from "@humanagi/shared/access-schema";
import { Value } from "typebox/value";
import { describe, expect, it } from "vitest";
import { PERSONAS } from "./personas";

describe("dev personas", () => {
  it("are nine, with unique ids", () => {
    expect(PERSONAS).toHaveLength(9);
    expect(new Set(PERSONAS.map((p) => p.id)).size).toBe(9);
  });

  it.each(PERSONAS.map((p) => [p.id, p] as const))(
    "%s matches the strict /v1/me schema",
    (_id, p) => {
      expect(Value.Check(MeResponseSchema, p.me)).toBe(true);
    },
  );
});
