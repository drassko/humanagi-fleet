import { describe, expect, it } from "vitest";
import { CSRF_EXEMPT, csrfRefusal } from "./csrf.js";

const ORIGIN = "https://console.example.test";

describe("the CSRF guard (§4)", () => {
  it("passes a same-origin fetch, with JSON or without a body", () => {
    expect(csrfRefusal({ "sec-fetch-site": "same-origin" }, ORIGIN)).toBeNull();
    expect(
      csrfRefusal(
        {
          "sec-fetch-site": "same-origin",
          "content-type": "application/json; charset=utf-8",
          "content-length": "2",
        },
        ORIGIN,
      ),
    ).toBeNull();
  });

  it("passes a matching Origin when Sec-Fetch-Site is absent", () => {
    expect(csrfRefusal({ origin: ORIGIN }, ORIGIN)).toBeNull();
  });

  it.each([
    ["cross-site", { "sec-fetch-site": "cross-site", origin: ORIGIN }, "sec-fetch-site"],
    ["same-site", { "sec-fetch-site": "same-site" }, "sec-fetch-site"],
    ["none (typed URL)", { "sec-fetch-site": "none" }, "sec-fetch-site"],
    ["no header and no Origin", {}, "origin"],
    ["another Origin", { origin: "https://evil.example" }, "origin"],
    ["the null Origin", { origin: "null" }, "origin"],
    [
      "a form body",
      {
        "sec-fetch-site": "same-origin",
        "content-type": "application/x-www-form-urlencoded",
        "content-length": "3",
      },
      "content-type",
    ],
    [
      "text/plain",
      {
        "sec-fetch-site": "same-origin",
        "content-type": "text/plain",
        "transfer-encoding": "chunked",
      },
      "content-type",
    ],
    [
      "a body without a type",
      { "sec-fetch-site": "same-origin", "content-length": "3" },
      "content-type",
    ],
  ])("refuses %s", (_name, headers, why) => {
    expect(csrfRefusal(headers, ORIGIN)).toBe(why);
  });

  it("exempts only the callback and robot enrollment (F-07)", () => {
    expect(CSRF_EXEMPT.map((r) => `${r.method} ${r.url}`)).toEqual([
      "POST /v1/auth/callback",
      "POST /v1/robot-enrollment",
    ]);
  });
});
