// Synthetic refusals (CLAUDE.md §5.2): codes and sentences only.
/** The problem each refused dispatch answers (F-18a design §7): status and type per refusal. */
import { describe, expect, it } from "vitest";
import { PROBLEM_TYPES } from "../plugins/problem.js";
import { refusalProblem, type Refusal, type RefusalCode } from "./dispatch.js";

const r = (code: RefusalCode): Refusal => ({ code, detail: `${code} (synthetic)` });

const statusOf = (refusals: Refusal[]) => {
  const p = refusalProblem(refusals);
  return { slug: p.slug, status: PROBLEM_TYPES[p.slug].status, type: PROBLEM_TYPES[p.slug].type };
};

describe("refusalProblem", () => {
  it("answers 409 run-active and 503 signing-unavailable when theirs is the first refusal", () => {
    expect(statusOf([r("run_active")])).toEqual({
      slug: "run-active",
      status: 409,
      type: "urn:humanagi:problem:run-active",
    });
    expect(statusOf([r("signing_unavailable")])).toEqual({
      slug: "signing-unavailable",
      status: 503,
      type: "urn:humanagi:problem:signing-unavailable",
    });
  });

  const rest: RefusalCode[] = [
    "robot_not_in_site",
    "robot_retired",
    "robot_offline",
    "robot_software",
    "no_signing_key",
    "model_mismatch",
    "no_kit",
    "no_map",
    "map_replaced",
    "needs_replan",
    "evaluating",
    "tables_building",
    "tables_too_large",
    "tables_failed",
    "no_point_cloud",
    "node_missing",
    "aim_out_of_range",
    "aim_unsupported",
    "aim_unknown_model",
    "slot_unsupported",
  ];

  it.each(rest)("answers 422 dispatch-refused for %s", (code) => {
    expect(statusOf([r(code)])).toEqual({
      slug: "dispatch-refused",
      status: 422,
      type: "urn:humanagi:problem:dispatch-refused",
    });
  });

  it("carries every refusal in check order, the first as the detail", () => {
    const p = refusalProblem([r("no_point_cloud"), r("node_missing")]);
    expect(p.detail).toBe("no_point_cloud (synthetic)");
    expect(p.reasons?.map((x) => x.code)).toEqual(["no_point_cloud", "node_missing"]);
  });
});
