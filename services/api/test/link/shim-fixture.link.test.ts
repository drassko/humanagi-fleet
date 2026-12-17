// F-08 §14 "The shim against the real robot-link": seeds one robot and writes
// its certificate, key and the robot root for the host-side shim test
// (packages/robot-sim/src/shim-real-link.test.ts). Skipped without LINK_OUT_DIR.
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "vitest";
import { clients, seedFleet } from "./support.js";

const OUT = process.env["LINK_OUT_DIR"];

describe.skipIf(!OUT)("the shim's robot", () => {
  it("is registered with a current certificate, and its files are written out", async () => {
    const c = await clients();
    try {
      const fleet = await seedFleet(c, 1, "shim");
      const [r] = fleet.robots;
      if (!r || !OUT) throw new Error("no robot");
      mkdirSync(OUT, { recursive: true });
      copyFileSync(r.files.cert, join(OUT, "cert.pem"));
      copyFileSync(r.files.key, join(OUT, "key.pem"));
      copyFileSync(r.files.ca, join(OUT, "root.pem"));
      writeFileSync(
        join(OUT, "robot.json"),
        JSON.stringify({ tenantId: r.tenantId, robotId: r.robotId }),
      );
    } finally {
      await c.close();
    }
  });
});
