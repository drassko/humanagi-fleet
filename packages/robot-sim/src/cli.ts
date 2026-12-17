// robot-sim CLI (F-06), dev and CI only.
//
//   pnpm --filter @humanagi/robot-sim sim -- --scenario <file> [--certs <dir>]
//       runs a conformance scenario against a local TestLinkServer.
//   pnpm --filter @humanagi/robot-sim sim -- --target <host:port> --certs <dir> --robots <n>
//   pnpm --filter @humanagi/robot-sim sim -- --target <host:port> --cert <pem> --key <pem> --ca <pem>
//       runs simulated robots against another RobotLink server, for smoke or
//       load tests, with no expectations. Identities come from each certificate.
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { robotIdentity } from "./identity.js";
import { SimRobot } from "./robot.js";
import { issueRobotFiles, simRobotId } from "./issue.js";
import { DEFAULT_CERTS, runScenario, SCENARIO_TENANT_ID } from "./scenario.js";

const EXAMPLE_MISSION = new URL("../fixtures/synthetic/example-mission.json", import.meta.url);

interface RobotFiles {
  cert: string;
  key: string;
  ca: string;
}

export function robotsFromCerts(dir: string, count: number): RobotFiles[] {
  const robots = readdirSync(join(dir, "robots"), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  if (robots.length < count)
    throw new Error(`${dir}/robots has ${robots.length} robot certificates; ${count} requested`);
  return robots.slice(0, count).map((name) => ({
    cert: join(dir, "robots", name, "cert.pem"),
    key: join(dir, "robots", name, "key.pem"),
    ca: join(dir, "root.pem"),
  }));
}

/** Issues the missing robot certificates (F-07), then lists `count` of them. */
async function robotsIssued(dir: string, count: number): Promise<RobotFiles[]> {
  await issueRobotFiles(
    dir,
    SCENARIO_TENANT_ID,
    Array.from({ length: count }, (_, i) => simRobotId(i)),
  );
  return robotsFromCerts(dir, count);
}

export async function main(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      target: { type: "string" },
      robots: { type: "string", default: "1" },
      certs: { type: "string" },
      cert: { type: "string" },
      key: { type: "string" },
      ca: { type: "string" },
      scenario: { type: "string" },
      "duration-ms": { type: "string" },
    },
    allowPositionals: false,
  });

  if (values.scenario) {
    const result = await runScenario(resolve(values.scenario), {
      robot: "sim",
      certs: resolve(values.certs ?? DEFAULT_CERTS),
    });
    for (const diff of result.diffs) console.error(`robot-sim: ${diff}`);
    console.log(`robot-sim: scenario ${result.pass ? "passed" : "failed"}: ${values.scenario}`);
    return result.pass ? 0 : 1;
  }

  if (!values.target) {
    console.error(
      "robot-sim: give --scenario <file>, or --target <host:port> with --certs or --cert/--key/--ca",
    );
    return 2;
  }
  const files: RobotFiles[] =
    values.cert && values.key && values.ca
      ? [{ cert: values.cert, key: values.key, ca: values.ca }]
      : await robotsIssued(resolve(values.certs ?? DEFAULT_CERTS), Number(values.robots));
  const content = readFileSync(EXAMPLE_MISSION, "utf8");
  const robots = files.map((f) => {
    const id = robotIdentity(readFileSync(f.cert));
    return new SimRobot({
      target: values.target ?? "",
      ...f,
      robotId: id.robotId,
      tenantId: id.tenantId,
      inventory: [{ name: "example-mission.json", content }],
      log: (message) => console.error(`robot-sim ${id.robotId}: ${message}`),
    });
  });
  await Promise.all(robots.map((r) => r.start()));
  console.log(`robot-sim: ${robots.length} robot(s) connecting to ${values.target}`);
  const stop = async (): Promise<void> => {
    await Promise.all(robots.map((r) => r.stop()));
  };
  const duration = values["duration-ms"] ? Number(values["duration-ms"]) : undefined;
  await new Promise<void>((done) => {
    if (duration !== undefined) setTimeout(done, duration);
    process.once("SIGINT", () => done());
    process.once("SIGTERM", () => done());
  });
  await stop();
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(`robot-sim: ${(error as Error).message}`);
      process.exit(1);
    },
  );
}
