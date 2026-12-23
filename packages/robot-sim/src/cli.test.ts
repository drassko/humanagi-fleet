// The CLI: a scenario run, and two robots against a TestLinkServer (F-06, item 26).
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { LinkType } from "@humanagi/proto";
import { main } from "./cli.js";
import { SCENARIO_DIR } from "./scenario.js";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  CERTS_DIR,
  DEV_FLEET_SCENE,
  devFleetCerts,
  ROBOT_IDS,
  startServer,
  until,
} from "./test/helpers.js";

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

  it("runs the dev fleet from the files dev:fleet wrote, issuing no certificate (F-10)", async () => {
    const certs = await devFleetCerts();
    const before = readdirSync(join(certs.dir, "robots")).sort();
    const { server, port } = await startServer();
    try {
      const run = main([
        "--fleet",
        DEV_FLEET_SCENE,
        "--target",
        `localhost:${port}`,
        "--certs",
        certs.dir,
        "--duration-ms",
        "3000",
      ]);
      await until(
        () =>
          new Set(server.transcript.filter((e) => e.envelope?.hello).map((e) => e.robotId)).size ===
          15,
      );
      expect(await run).toBe(0);
      expect(readdirSync(join(certs.dir, "robots")).sort()).toEqual(before);
    } finally {
      await server.close();
      rmSync(certs.dir, { recursive: true, force: true });
    }
  });

  it("in --fleet mode, a control line typed on its input changes a running robot (F-43)", async () => {
    const certs = await devFleetCerts();
    const { server, port } = await startServer();
    const input = new PassThrough();
    const out: string[] = [];
    try {
      const run = main(
        [
          "--fleet",
          DEV_FLEET_SCENE,
          "--target",
          `localhost:${port}`,
          "--certs",
          certs.dir,
          "--duration-ms",
          "4000",
        ],
        { input, out: (line) => out.push(line) },
      );
      const sim01 = certs.ids.get("SIM-01") ?? "";
      const latest = () =>
        server.transcript.filter((e) => e.robotId === sim01 && e.envelope?.state).at(-1)?.envelope
          ?.state;
      await until(() => latest() !== undefined, 10_000, "SIM-01's snapshot");
      input.write("SIM-01 battery 9\nSIM-01 link cellular_4g 30\n");
      await until(() => latest()?.battery?.socPercent === 9, 5_000, "battery 9");
      await until(() => latest()?.link?.type === LinkType.LINK_TYPE_CELLULAR_4G, 5_000, "the link");
      expect(out).toContain("SIM-01: battery done");
      input.end();
      expect(await run).toBe(0);
    } finally {
      await server.close();
      rmSync(certs.dir, { recursive: true, force: true });
    }
  });

  it("refuses --uploads without --ingest (F-12)", async () => {
    expect(
      await main([
        "--fleet",
        DEV_FLEET_SCENE,
        "--target",
        "localhost:1",
        "--certs",
        ".",
        "--uploads",
      ]),
    ).toBe(2);
  });

  it("refuses --fleet without --target and --certs", async () => {
    expect(await main(["--fleet", DEV_FLEET_SCENE])).toBe(2);
  });

  it("refuses --graph without --map-version, and the reverse (F-14a)", async () => {
    expect(await main(["--target", "localhost:1", "--graph", "graph.json"])).toBe(2);
    expect(await main(["--target", "localhost:1", "--map-version", "3"])).toBe(2);
    expect(
      await main(["--target", "localhost:1", "--graph", "graph.json", "--map-version", "0"]),
    ).toBe(2);
  });

  it("explains its usage without arguments", async () => {
    expect(await main([])).toBe(2);
  });
});
