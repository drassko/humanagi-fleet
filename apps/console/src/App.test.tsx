import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { App } from "./App.js";

describe("console skeleton", () => {
  it("renders the product name", () => {
    expect(renderToString(<App />)).toContain("HumanAGI Fleet");
  });
});
