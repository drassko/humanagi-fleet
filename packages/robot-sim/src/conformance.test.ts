// Every conformance scenario passes with SimRobot (F-06, item 26).
import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SCENARIO_DIR, loadScenario, runScenario } from "./scenario.js";
import { CERTS_DIR } from "./test/helpers.js";

const files = readdirSync(SCENARIO_DIR)
  .filter((f) => f.endsWith(".json") && f !== "example-mission.json")
  .sort();

describe("conformance scenarios", () => {
  it("has the scenarios the design lists", () => {
    expect(files).toEqual([
      "ack-sequences.json",
      "clock-unknown-reoffer.json",
      "connect-order.json",
      "event-replay-after-restart.json",
      "late-stop.json",
      "manual-run.json",
      "mission-run.json",
      "offline-modes.json",
      "reconnect-reoffer.json",
      "reject-reasons.json",
      "reset-wrong-error.json",
      "revision-mismatch.json",
      "second-stream.json",
      "unknowns.json",
    ]);
  });

  it.each(files)("%s matches the scenario schema", (file) => {
    expect(() => loadScenario(`${SCENARIO_DIR}/${file}`)).not.toThrow();
  });

  it.concurrent.each(files)("%s passes with SimRobot", async (file) => {
    const result = await runScenario(`${SCENARIO_DIR}/${file}`, { robot: "sim", certs: CERTS_DIR });
    expect(result.diffs).toEqual([]);
    expect(result.pass).toBe(true);
  });
});
