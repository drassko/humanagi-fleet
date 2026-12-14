import { describe, expect, it } from "vitest";
import { productionFeatures } from "./features";

describe("productionFeatures", () => {
  // F-31 changes this test when it registers Sites and Users (CUJ 6).
  it("registers no feature pages in F-02", () => {
    expect(productionFeatures).toEqual([]);
  });
});
