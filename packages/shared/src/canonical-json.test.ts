import { describe, expect, it } from "vitest";
import { canonicalJson } from "./canonical-json.js";

describe("canonicalJson", () => {
  it("sorts keys at every level and drops undefined", () => {
    expect(canonicalJson({ b: 1, a: { d: true, c: "x" }, e: undefined })).toBe(
      '{"a":{"c":"x","d":true},"b":1}',
    );
  });

  // Vectors from RFC 8785 §3.2.2 and §3.2.3.
  it("writes numbers in RFC 8785 form", () => {
    expect(canonicalJson([Number("333333333.33333329"), 1e30, 4.5, 0.002, 1e-27, -0])).toBe(
      "[333333333.3333333,1e+30,4.5,0.002,1e-27,0]",
    );
    expect(canonicalJson(1.0)).toBe("1");
  });

  it("escapes strings as RFC 8785 does", () => {
    expect(canonicalJson('€$\u000F\nA\'B"\\\\"/')).toBe('"€$\\u000f\\nA\'B\\"\\\\\\\\\\"/"');
  });

  it("orders keys by UTF-16 code units", () => {
    expect(canonicalJson({ "€": 1, "\r": 2, "1": 3, é: 4, "😀": 5 })).toBe(
      '{"\\r":2,"1":3,"é":4,"€":1,"😀":5}',
    );
  });

  it("keeps array order and nests", () => {
    expect(canonicalJson({ z: [3, { y: null, x: "a" }], a: [] })).toBe(
      '{"a":[],"z":[3,{"x":"a","y":null}]}',
    );
  });

  it("refuses NaN and infinities", () => {
    expect(() => canonicalJson({ a: Number.NaN })).toThrow(RangeError);
    expect(() => canonicalJson([Number.POSITIVE_INFINITY])).toThrow(RangeError);
    expect(() => canonicalJson(Number.NEGATIVE_INFINITY)).toThrow(RangeError);
  });
});
