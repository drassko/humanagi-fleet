// Conformance scenarios (F-06, item 24): a scenario plays the platform side
// with a TestLinkServer, runs its steps on a robot, and checks the messages the
// robot sends. The same files test SimRobot here and the shim in F-41.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import {
  Command,
  Envelope,
  activityFromJSON,
  type AgentKind,
  agentKindToJSON,
} from "@humanagi/proto";
import { SimRobot, missionFile, type MissionSource, type RobotSetup } from "./robot.js";
import { TestLinkServer, type TranscriptEntry } from "./testing/server.js";
import { issueRobotFiles } from "./issue.js";

const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));
export const SCENARIO_SCHEMA = resolve(PACKAGE_ROOT, "fixtures/scenario.schema.json");
export const SCENARIO_DIR = resolve(PACKAGE_ROOT, "fixtures/synthetic");
export const DEFAULT_CERTS = resolve(PACKAGE_ROOT, ".certs");
export const SCENARIO_TENANT_ID = "00000000-0000-4000-8000-0000000000a1";
export const SCENARIO_ROBOT_ID = "00000000-0000-4000-8000-0000000000b1";
const DEFAULT_SETTLE_MS = 3_000;

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

interface SetupFile {
  name: string;
  content?: string;
  content_file?: string;
}

export interface Step {
  id: string;
  at_ms: number;
  action:
    | "send_command"
    | "edit_mission"
    | "close"
    | "blackhole"
    | "restart"
    | "delay_clock_samples"
    | "send_unknown_body"
    | "wait"
    | "start_manual_run"
    | "open_second_stream"
    | "withhold_hello";
  command?: { [key: string]: Json };
  issued_offset_ms?: number;
  reoffer?: string;
  before_clock?: boolean;
  name?: string;
  content?: string;
  content_file?: string;
  field_number?: number;
  ms?: number;
}

export interface Expectation {
  id: string;
  kind: "message" | "absent";
  body: "hello" | "state" | "pose" | "event" | "inventory" | "ack" | "clock_probe" | "stream_end";
  match?: { [path: string]: Json };
  within_ms?: number;
  exclusive?: boolean;
}

export interface Scenario {
  name: string;
  description: string;
  setup: { inventory: SetupFile[]; activity?: string; error_id?: string };
  steps: Step[];
  expect: Expectation[];
  exempt?: { [agentKind: string]: string[] };
  settle_ms?: number;
}

/** What a robot under test must offer; SimRobot has all of it. */
export interface RobotUnderTest {
  stop(): Promise<void>;
  close?(): Promise<void>;
  blackhole?(ms: number): Promise<void>;
  restart?(): Promise<void>;
  editMission?(name: string, content: string): void;
  startManualRun?(name: string): void;
  openSecondStream?(): Promise<void>;
  withholdHello?(): Promise<void>;
}

export interface ScenarioOptions {
  robot: "sim" | { connect: (port: number, setup: RobotSetup) => Promise<RobotUnderTest> };
  agentKind?: AgentKind;
  /** The development robot CA's output directory. */
  certs?: string;
}

export interface ScenarioResult {
  pass: boolean;
  diffs: string[];
}

const BODY_KEY: Record<Expectation["body"], keyof Envelope | undefined> = {
  hello: "hello",
  state: "state",
  pose: "pose",
  event: "event",
  inventory: "inventory",
  ack: "ack",
  clock_probe: "clockProbe",
  stream_end: undefined,
};

let validator: ValidateFunction | undefined;

/** Reads and validates a scenario file against fixtures/scenario.schema.json. */
export function loadScenario(file: string): Scenario {
  if (!validator) {
    const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false });
    validator = ajv.compile(JSON.parse(readFileSync(SCENARIO_SCHEMA, "utf8")) as object);
  }
  const data: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!validator(data))
    throw new Error(
      `${file} does not match the scenario schema: ${JSON.stringify(validator.errors)}`,
    );
  return data as Scenario;
}

function contentOf(item: { content?: string; content_file?: string }, base: string): string {
  if (item.content !== undefined) return item.content;
  if (item.content_file !== undefined)
    return readFileSync(resolve(base, item.content_file), "utf8");
  throw new Error("a mission file needs content or content_file");
}

/** The value at a dotted path of an Envelope in canonical JSON, plus `_stream`. */
function valueAt(entry: TranscriptEntry, path: string): unknown {
  if (path === "_stream") return entry.stream;
  let value: unknown = entry.envelope ? Envelope.toJSON(entry.envelope) : {};
  for (const part of path.split(".")) {
    if (value === undefined || value === null) return undefined;
    value = Array.isArray(value) ? value[Number(part)] : (value as Record<string, unknown>)[part];
  }
  return value;
}

/** A JSON value as a string, for comparison. */
function scalar(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint")
    return String(value);
  return JSON.stringify(value) ?? "undefined";
}

/** Canonical JSON leaves out default values; a missing field matches its default. */
function isDefault(expected: Json): boolean {
  return (
    expected === false ||
    expected === 0 ||
    expected === "0" ||
    expected === "" ||
    (typeof expected === "string" && expected.endsWith("_UNSPECIFIED"))
  );
}

class Matcher {
  readonly bindings = new Map<string, string>();
  private cursor = 0;
  private previousAt: number;
  private readonly watches: { exp: Expectation; from: number; until: number }[] = [];
  readonly diffs: string[] = [];

  constructor(
    private readonly expects: Expectation[],
    private readonly skip: Set<string>,
    start: number,
  ) {
    this.previousAt = start;
    this.advanceOverAbsent();
  }

  private matches(exp: Expectation, entry: TranscriptEntry, bind: boolean): boolean {
    if (exp.body === "stream_end") {
      if (entry.kind !== "stream_end") return false;
    } else {
      const key = BODY_KEY[exp.body];
      if (entry.kind !== "message" || !key || entry.envelope?.[key] === undefined) return false;
    }
    const pending = new Map<string, string>();
    for (const [path, expected] of Object.entries(exp.match ?? {})) {
      const actual = valueAt(entry, path);
      if (typeof expected === "string" && expected.startsWith("$")) {
        const bound = this.bindings.get(expected) ?? pending.get(expected);
        if (bound === undefined) {
          if (actual === undefined || actual === "") return false;
          pending.set(expected, scalar(actual));
        } else if (scalar(actual) !== bound) return false;
        continue;
      }
      if (actual === undefined) {
        if (!isDefault(expected)) return false;
        continue;
      }
      if (typeof actual === "object" || typeof expected === "object") {
        if (JSON.stringify(actual) !== JSON.stringify(expected)) return false;
      } else if (scalar(actual) !== scalar(expected)) return false;
    }
    if (bind) for (const [k, v] of pending) this.bindings.set(k, v);
    return true;
  }

  private advanceOverAbsent(): void {
    while (this.cursor < this.expects.length) {
      const exp = this.expects[this.cursor];
      if (!exp) break;
      if (this.skip.has(exp.id)) {
        this.cursor += 1;
      } else if (exp.kind === "absent") {
        this.watches.push({
          exp,
          from: this.previousAt,
          until: this.previousAt + (exp.within_ms ?? 0),
        });
        this.cursor += 1;
      } else break;
    }
  }

  feed(entry: TranscriptEntry): void {
    for (const w of this.watches) {
      if (entry.at >= w.from && entry.at <= w.until && this.matches(w.exp, entry, false)) {
        this.diffs.push(`${w.exp.id}: a matching ${w.exp.body} arrived, but none was expected`);
      }
    }
    const exp = this.expects[this.cursor];
    if (!exp) return;
    if (this.matches(exp, entry, true)) {
      if (exp.within_ms !== undefined && entry.at - this.previousAt > exp.within_ms) {
        this.diffs.push(
          `${exp.id}: arrived after ${entry.at - this.previousAt} ms, expected within ${exp.within_ms} ms`,
        );
      }
      this.previousAt = entry.at;
      this.cursor += 1;
      this.advanceOverAbsent();
      return;
    }
    if (exp.exclusive && exp.body !== "stream_end" && entry.kind === "message") {
      const key = BODY_KEY[exp.body];
      if (key && entry.envelope?.[key] !== undefined) {
        this.diffs.push(
          `${exp.id}: another ${exp.body} arrived first: ${JSON.stringify(Envelope.toJSON(entry.envelope))}`,
        );
      }
    }
  }

  get done(): boolean {
    return this.cursor >= this.expects.length && this.watches.every((w) => Date.now() > w.until);
  }

  finish(): string[] {
    for (let i = this.cursor; i < this.expects.length; i += 1) {
      const exp = this.expects[i];
      if (exp && exp.kind === "message" && !this.skip.has(exp.id)) {
        this.diffs.push(`${exp.id}: no ${exp.body} matching ${JSON.stringify(exp.match ?? {})}`);
        break;
      }
    }
    return this.diffs;
  }
}

/** Replaces "$name", "$sha256(<file>)" and "$sha256_first(<file>)" in a command's strings. */
function substitute(value: Json, resolveToken: (token: string) => string): Json {
  if (typeof value === "string") return value.startsWith("$") ? resolveToken(value) : value;
  if (Array.isArray(value)) return value.map((v) => substitute(v, resolveToken));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, substitute(v, resolveToken)]),
    );
  }
  return value;
}

/** An Envelope with an empty field of an unknown number, as raw bytes. */
function unknownBody(fieldNumber: number): Buffer {
  const known = Envelope.encode(
    Envelope.fromPartial({ messageId: randomUUID(), seq: 0n, sentAt: new Date() }),
  ).finish();
  // Tag (field number, wire type 2) as a varint, then length 0.
  const tag: number[] = [];
  for (let v = (fieldNumber << 3) | 2; ; v >>>= 7) {
    if (v < 0x80) {
      tag.push(v);
      break;
    }
    tag.push((v & 0x7f) | 0x80);
  }
  return Buffer.concat([known, Buffer.from([...tag, 0])]);
}

/** Runs one scenario file and reports whether the robot's messages matched. */
export async function runScenario(file: string, opts: ScenarioOptions): Promise<ScenarioResult> {
  const scenario = loadScenario(file);
  const base = dirname(file);
  const certs = opts.certs ?? DEFAULT_CERTS;
  const kind =
    opts.agentKind !== undefined ? agentKindToJSON(opts.agentKind) : "AGENT_KIND_SIMULATOR";
  const skip = new Set(scenario.exempt?.[kind] ?? []);

  const server = new TestLinkServer({
    ca: `${certs}/root.pem`,
    cert: `${certs}/servers/robot-link/cert.pem`,
    key: `${certs}/servers/robot-link/key.pem`,
  });
  const port = await server.listen();
  const inventory: MissionSource[] = scenario.setup.inventory.map((f) => ({
    name: f.name,
    content: contentOf(f, base),
  }));
  const setup: RobotSetup = {
    inventory,
    ...(scenario.setup.activity ? { activity: activityFromJSON(scenario.setup.activity) } : {}),
    ...(scenario.setup.error_id ? { errorId: scenario.setup.error_id } : {}),
  };

  // Mission hashes as the platform learns them from MissionInventory.
  const firstHash = new Map<string, string>();
  const lastHash = new Map<string, string>();
  for (const f of inventory) firstHash.set(f.name, missionFile(f).sha256Hex);

  const start = Date.now();
  const matcher = new Matcher(scenario.expect, skip, start);
  server.onMessage((entry) => {
    const files = entry.envelope?.inventory?.files ?? [];
    for (const f of files) {
      const hex = Buffer.from(f.sha256).toString("hex");
      if (!firstHash.has(f.name)) firstHash.set(f.name, hex);
      lastHash.set(f.name, hex);
    }
    matcher.feed(entry);
  });

  const resolveToken = (token: string): string => {
    const sha = /^\$sha256(_first)?\((.+)\)$/.exec(token);
    if (sha) {
      const hex = (sha[1] ? firstHash : lastHash).get(sha[2] ?? "") ?? firstHash.get(sha[2] ?? "");
      if (!hex) throw new Error(`no hash known for ${sha[2]}`);
      return hex;
    }
    const bound = matcher.bindings.get(token);
    if (bound === undefined) throw new Error(`${token} is not bound yet`);
    return bound;
  };

  let robot: RobotUnderTest;
  const sent = new Map<string, Command>();
  const diffs: string[] = [];
  const runStep = async (step: Step): Promise<void> => {
    if (skip.has(step.id)) return;
    const need = <K extends keyof RobotUnderTest>(name: K): NonNullable<RobotUnderTest[K]> => {
      const fn = robot[name];
      if (!fn) throw new Error(`the robot under test cannot ${name}`);
      return (fn as (...args: unknown[]) => unknown).bind(robot) as NonNullable<RobotUnderTest[K]>;
    };
    switch (step.action) {
      case "send_command": {
        let command: Command;
        if (step.reoffer) {
          const earlier = sent.get(step.reoffer);
          if (!earlier) throw new Error(`${step.id}: no command from step ${step.reoffer}`);
          command = earlier;
        } else {
          const json = substitute(step.command ?? {}, resolveToken) as Record<string, Json>;
          const parsed = Command.fromJSON(json);
          const isDispatch = parsed.dispatch !== undefined;
          command = {
            ...parsed,
            commandId: parsed.commandId || randomUUID(),
            issuedAt: new Date(Date.now() + (step.issued_offset_ms ?? 0)),
            ttlMs: parsed.ttlMs || (isDispatch ? 30_000 : 10_000),
          };
        }
        sent.set(step.id, command);
        if (step.before_clock) server.sendCommandNow(SCENARIO_ROBOT_ID, command);
        else server.sendCommand(SCENARIO_ROBOT_ID, command);
        return;
      }
      case "edit_mission":
        need("editMission")(step.name ?? "", contentOf(step, base));
        return;
      case "close":
        return need("close")();
      case "blackhole":
        return need("blackhole")(step.ms ?? 0);
      case "restart":
        return need("restart")();
      case "delay_clock_samples":
        server.delayClockSamples(step.ms ?? 0);
        return;
      case "send_unknown_body":
        server.sendRaw(SCENARIO_ROBOT_ID, unknownBody(step.field_number ?? 30));
        return;
      case "start_manual_run":
        need("startManualRun")(step.name ?? "");
        return;
      case "open_second_stream":
        return need("openSecondStream")();
      case "withhold_hello":
        return need("withholdHello")();
      case "wait":
        return;
    }
  };

  // Steps at 0 ms run before the robot connects.
  robot = { stop: () => Promise.resolve() };
  for (const step of scenario.steps.filter(
    (s) => s.at_ms === 0 && s.action === "delay_clock_samples",
  )) {
    await runStep(step);
  }
  if (opts.robot === "sim") {
    // F-07: robot certificates come from the signer core; issue the scenario robot's if missing.
    await issueRobotFiles(certs, SCENARIO_TENANT_ID, [SCENARIO_ROBOT_ID]);
    const sim = new SimRobot({
      target: `localhost:${port}`,
      ca: `${certs}/root.pem`,
      cert: `${certs}/robots/${SCENARIO_ROBOT_ID}/cert.pem`,
      key: `${certs}/robots/${SCENARIO_ROBOT_ID}/key.pem`,
      robotId: SCENARIO_ROBOT_ID,
      tenantId: SCENARIO_TENANT_ID,
      inventory,
      setup,
      viaProxy: true,
      log: () => undefined,
    });
    await sim.start();
    robot = sim;
  } else {
    robot = await opts.robot.connect(port, setup);
  }
  // Step times and the deadline count from here, after the robot connected, so
  // a robot that takes longer to start (the shim's three processes, F-41) does
  // not lose step time. The Matcher keeps `start` for its windows.
  const stepsStart = Date.now();

  const timers = scenario.steps
    .filter((s) => !(s.at_ms === 0 && s.action === "delay_clock_samples"))
    .map((step) =>
      setTimeout(
        () => {
          runStep(step).catch((error: unknown) =>
            diffs.push(`${step.id}: ${(error as Error).message}`),
          );
        },
        Math.max(0, stepsStart + step.at_ms - Date.now()),
      ),
    );
  const lastStep = Math.max(0, ...scenario.steps.map((s) => s.at_ms));
  const deadline = stepsStart + lastStep + (scenario.settle_ms ?? DEFAULT_SETTLE_MS);
  while (Date.now() < deadline && !(Date.now() > stepsStart + lastStep && matcher.done)) {
    await new Promise((r) => setTimeout(r, 50));
  }
  for (const t of timers) clearTimeout(t);
  await robot.stop();
  await server.close();
  diffs.push(...matcher.finish());
  return { pass: diffs.length === 0, diffs };
}
