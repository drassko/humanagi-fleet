// robot-sim CLI (F-06), dev and CI only.
//
//   pnpm --filter @humanagi/robot-sim sim -- --scenario <file> [--certs <dir>]
//       runs a conformance scenario against a local TestLinkServer.
//   pnpm --filter @humanagi/robot-sim sim -- --target <host:port> --certs <dir> --robots <n>
//   pnpm --filter @humanagi/robot-sim sim -- --target <host:port> --cert <pem> --key <pem> --ca <pem>
//       runs simulated robots against another RobotLink server, for smoke or
//       load tests, with no expectations. Identities come from each certificate.
//   pnpm --filter @humanagi/robot-sim sim -- --fleet <scene> --target <host:port> --certs <dir>
//       runs the dev fleet (F-10): the scene's robots in their starting states,
//       with the certificates and robots.json that `pnpm dev:fleet` wrote to
//       <dir>. It never issues a certificate. Lines typed on standard input
//       change a running robot (F-43, control.ts); type "help".
//       With --uploads --ingest <host:port>, the scripts' upload steps send
//       their captures to ingest (F-12); without --uploads they do nothing.
//   --graph <graph.json> --map-version <n> (F-14a), with --fleet or --target:
//       navigating robots walk the real pose graph and report that version.
//   --signing-key <pub.pem> --ingest <host:port> [--registry <json>] (F-18a), with --fleet:
//       robots take deliveries as robots behind the shim do: they announce the
//       feature, hold the platform key, report the registry and fetch from ingest.
import { readdirSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { MapRegistryEntry } from "@humanagi/proto";
import { applyControl, parseControl } from "./control.js";
import { loadSigningKey } from "./delivery.js";
import { readScene, runFleet } from "./fleet.js";
import { loadGraph, type WalkGraph } from "./graph-walk.js";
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

export interface CliIo {
  /** The dev fleet's control lines (F-43); the script entry passes process.stdin. */
  input?: NodeJS.ReadableStream;
  /** Where control answers go; default console.log. */
  out?: (line: string) => void;
}

export async function main(argv: string[], io: CliIo = {}): Promise<number> {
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
      fleet: { type: "string" },
      ingest: { type: "string" },
      uploads: { type: "boolean", default: false },
      "server-name": { type: "string" },
      // F-14a: a real pose graph to walk, and the map version to report.
      graph: { type: "string" },
      "map-version": { type: "string" },
      // F-18a: deliveries in the dev fleet: the platform key's public half and the registry.
      "signing-key": { type: "string" },
      registry: { type: "string" },
      "duration-ms": { type: "string" },
    },
    allowPositionals: false,
  });

  // F-14a: --graph and --map-version go together.
  if ((values.graph === undefined) !== (values["map-version"] === undefined)) {
    console.error("robot-sim: give --graph <file> and --map-version <n> together");
    return 2;
  }
  let walk: { graph: WalkGraph; mapVersion: number } | undefined;
  if (values.graph !== undefined && values["map-version"] !== undefined) {
    const mapVersion = Number(values["map-version"]);
    if (!Number.isInteger(mapVersion) || mapVersion < 1) {
      console.error("robot-sim: --map-version must be a whole number above 0");
      return 2;
    }
    walk = { graph: loadGraph(resolve(values.graph)), mapVersion };
  }

  if (values.scenario) {
    const result = await runScenario(resolve(values.scenario), {
      robot: "sim",
      certs: resolve(values.certs ?? DEFAULT_CERTS),
    });
    for (const diff of result.diffs) console.error(`robot-sim: ${diff}`);
    console.log(`robot-sim: scenario ${result.pass ? "passed" : "failed"}: ${values.scenario}`);
    return result.pass ? 0 : 1;
  }

  if (values.fleet) {
    if (!values.target || !values.certs) {
      console.error("robot-sim: --fleet needs --target <host:port> and --certs <dir>");
      return 2;
    }
    if (values.uploads && !values.ingest) {
      console.error("robot-sim: --uploads needs --ingest <host:port>");
      return 2;
    }
    if (values["signing-key"] && !values.ingest) {
      console.error("robot-sim: --signing-key needs --ingest <host:port>");
      return 2;
    }
    const scene = readScene(resolve(values.fleet));
    const delivery = values["signing-key"]
      ? {
          keys: loadSigningKey(readFileSync(resolve(values["signing-key"]), "utf8")),
          registry: values.registry
            ? (JSON.parse(readFileSync(resolve(values.registry), "utf8")) as MapRegistryEntry[])
            : [],
          ingest: values.ingest ?? "",
        }
      : undefined;
    const fleet = await runFleet({
      scene,
      target: values.target,
      certs: resolve(values.certs),
      ...(values.uploads && values.ingest ? { ingest: values.ingest } : {}),
      ...(delivery === undefined ? {} : { delivery }),
      ...(values["server-name"] ? { serverName: values["server-name"] } : {}),
      ...(walk ?? {}),
    });
    console.log(
      `robot-sim: dev fleet of ${fleet.robots.size} robot(s) connecting to ${values.target}` +
        (values.uploads ? `, uploading to ${values.ingest}` : ""),
    );
    // The control channel (F-43). terminal: false and no output: standard
    // input is never put in raw mode, so Ctrl-C stays the process SIGINT that
    // waitForEnd listens for. End of input leaves the fleet running.
    const reader = io.input ? createInterface({ input: io.input, terminal: false }) : undefined;
    if (reader) {
      const out = io.out ?? ((line: string) => console.log(line));
      const names = scene.robots.map((r) => r.name);
      out('robot-sim: type "help" for dev-fleet commands');
      reader.on("line", (line) => {
        const control = parseControl(line);
        if (control) applyControl(fleet, names, control, out);
      });
    }
    await waitForEnd(values["duration-ms"]);
    reader?.close();
    await fleet.stop();
    return 0;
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
      ...(walk ?? {}),
      log: (message) => console.error(`robot-sim ${id.robotId}: ${message}`),
    });
  });
  await Promise.all(robots.map((r) => r.start()));
  console.log(`robot-sim: ${robots.length} robot(s) connecting to ${values.target}`);
  const stop = async (): Promise<void> => {
    await Promise.all(robots.map((r) => r.stop()));
  };
  await waitForEnd(values["duration-ms"]);
  await stop();
  return 0;
}

/** Waits for the duration, if given, or for SIGINT or SIGTERM. */
async function waitForEnd(durationMs: string | undefined): Promise<void> {
  const duration = durationMs ? Number(durationMs) : undefined;
  await new Promise<void>((done) => {
    if (duration !== undefined) setTimeout(done, duration);
    process.once("SIGINT", () => done());
    process.once("SIGTERM", () => done());
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2), { input: process.stdin }).then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(`robot-sim: ${(error as Error).message}`);
      process.exit(1);
    },
  );
}
