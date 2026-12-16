// The CLI: a scenario run, and two robots against a TestLinkServer (F-06, item 26).
import { describe, expect, it } from "vitest";
import { main } from "./cli.js";
import { SCENARIO_DIR } from "./scenario.js";
import { CERTS_DIR, ROBOT_IDS, startServer, until } from "./test/helpers.js";

describe("robot-sim CLI", () => {
  it("runs a scenario", async () => {
    expect(
      await main(["--scenario", `${SCENARIO_DIR}/mission-run.json`, "--certs", CERTS_DIR]),
    ).toBe(0);
  });

  it("runs two robots from --certs against a target", async () => {
    const { server, port } = await startServer();
    const run = main([
      "--target",
      `localhost:${port}`,
      "--robots",
      "2",
      "--certs",
      CERTS_DIR,
      "--duration-ms",
      "3000",
    ]);
    await until(
      () =>
        new Set(server.transcript.filter((e) => e.envelope?.hello).map((e) => e.robotId)).size ===
        2,
    );
    expect(await run).toBe(0);
    const ids = new Set(server.transcript.filter((e) => e.envelope?.hello).map((e) => e.robotId));
    expect([...ids].sort()).toEqual([...ROBOT_IDS].sort());
    await server.close();
  });

  it("explains its usage without arguments", async () => {
    expect(await main([])).toBe(2);
  });
});
