// Every conformance scenario through the robot-side shim (F-41, Technical Plan §11).
//
// Runs only when SHIM_PYTHON names the shim's Python (edge/shim/.venv/bin/python),
// so `pnpm test` stays Node-only; CI's edge-shim job sets it. The scenarios run
// one after another: each starts its own fake nav stack, agent and shim.
import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AgentKind } from "@humanagi/proto";
import { SCENARIO_DIR, runScenario } from "./scenario.js";
import { CERTS_DIR } from "./test/helpers.js";
import { startShimRobot } from "./testing/shim.js";

const python = process.env.SHIM_PYTHON;
const files = readdirSync(SCENARIO_DIR)
  .filter((f) => f.endsWith(".json") && f !== "example-mission.json")
  .sort();

describe.skipIf(!python)("conformance scenarios through the shim", () => {
  it.each(files)(
    "%s passes for AGENT_KIND_SHIM",
    async (file) => {
      const result = await runScenario(`${SCENARIO_DIR}/${file}`, {
        robot: {
          connect: (port, setup) =>
            startShimRobot(port, setup, { python: python ?? "", certs: CERTS_DIR }),
        },
        agentKind: AgentKind.AGENT_KIND_SHIM,
        certs: CERTS_DIR,
      });
      expect(result.diffs).toEqual([]);
      expect(result.pass).toBe(true);
    },
    120_000,
  );
});
