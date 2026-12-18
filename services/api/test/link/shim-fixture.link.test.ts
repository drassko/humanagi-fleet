// F-08 §14 "The shim against the real robot-link": seeds one robot and writes
// its certificate, key and the robot root for the host-side shim test
// (packages/robot-sim/src/shim-real-link.test.ts). Skipped without LINK_OUT_DIR.
// This container runs as root; LINK_OUT_OWNER (uid:gid, set by `pnpm test:link`)
// hands the files to the host user, so the key can stay readable by its owner only.
// F-10: the robot's person is also an operator at its site, with a console
// session, so the host test can send commands through Nginx; robot.json carries
// the session cookie and is readable by its owner only.
import { chmodSync, chownSync, copyFileSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "vitest";
import { clients, consoleSession, grantOperator, seedFleet } from "./support.js";

const OUT = process.env["LINK_OUT_DIR"];
const OWNER = process.env["LINK_OUT_OWNER"];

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
      await grantOperator(c, fleet);
      const { cookie, context } = await consoleSession(c, fleet);
      writeFileSync(
        join(OUT, "robot.json"),
        JSON.stringify({
          tenantId: r.tenantId,
          robotId: r.robotId,
          siteId: r.siteId,
          cookie,
          context,
        }),
        { mode: 0o600 },
      );
      // The mode applies only to a new file; an earlier run's file is narrowed too.
      chmodSync(join(OUT, "robot.json"), 0o600);
      const [uid, gid] = (OWNER ?? "").split(":").map(Number);
      if (
        uid !== undefined &&
        gid !== undefined &&
        Number.isInteger(uid) &&
        Number.isInteger(gid)
      ) {
        chownSync(OUT, uid, gid);
        for (const f of readdirSync(OUT)) chownSync(join(OUT, f), uid, gid);
      }
    } finally {
      await c.close();
    }
  });
});
