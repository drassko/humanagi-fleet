// The dev fleet (F-10, Technical Plan §11): simulated robots in fixed starting
// states from a scene file, so the fleet screens show every status; since F-43
// a robot may also have a script (script.ts) that changes it on a schedule. Dev and CI
// only; the robots and their certificates are registered by `pnpm dev:fleet`
// (services/api/scripts/dev-fleet.ts), which writes `robots.json` and each
// robot's files. This module never issues a certificate.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { Activity, MissionResult, type MapRegistryEntry } from "@humanagi/proto";
import { robotIdentity } from "./identity.js";
import type { RobotRole } from "./nav.js";
import { SimRobot } from "./robot.js";
import {
  applyAction,
  errorReason,
  LINKS,
  parseScript,
  runScript,
  ScriptUploads,
  type Action,
  type Script,
  type ScriptHandle,
} from "./script.js";
import { MissionUploads } from "./mission-uploads.js";
import { FolderFileStore, ingestClient, Uploader } from "./upload.js";
import type { WalkGraph } from "./graph-walk.js";

/** A robot's starting state in the scene. */
export type SceneState =
  "idle" | "charging" | "navigating" | "running" | "paused" | "error" | "maintenance";

export interface SceneRobot {
  name: string;
  /** A seeded robot model code (GO2-W, A2-W, G1). */
  model: string;
  role: RobotRole;
  state: SceneState;
  /** false: registered but never started, so it reads Offline. Default true. */
  start?: boolean;
  battery?: number;
  charging?: boolean;
  link?: { type: "wifi" | "cellular_4g" | "cellular_5g" | "ethernet"; signal: number };
  maintenanceReason?: string;
  error?: { reason: string; message: string };
  /** A schedule of changes (F-43), checked by readScene. */
  script?: Script;
}

export interface Scene {
  /** The mission file running robots run, relative to the scene file. */
  mission: string;
  robots: SceneRobot[];
  /** F-14a: the synthetic walk on a graph; each robot's seed is `seed` plus its index. */
  walk?: { speedMps: number; seed: number };
}

/** One registered robot, as `pnpm dev:fleet` writes it to `robots.json`. */
export interface ManifestRobot {
  name: string;
  robotId: string;
  siteId: string;
}

const STATES = new Set<SceneState>([
  "idle",
  "charging",
  "navigating",
  "running",
  "paused",
  "error",
  "maintenance",
]);

/** Reads and checks a scene file; the mission path is resolved next to it. */
export function readScene(path: string): Scene & { missionPath: string } {
  const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<Scene>;
  if (typeof raw.mission !== "string" || !Array.isArray(raw.robots)) {
    throw new Error(`${path}: a scene needs "mission" and "robots"`);
  }
  const names = new Set<string>();
  for (const r of raw.robots) {
    if (!r.name || names.has(r.name)) throw new Error(`${path}: robot names must be unique`);
    names.add(r.name);
    if (!STATES.has(r.state)) throw new Error(`${path}: ${r.name} has an unknown state`);
    if (r.role !== "inspection" && r.role !== "guide") {
      throw new Error(`${path}: ${r.name} has an unknown role`);
    }
    if (r.link && !(r.link.type in LINKS)) throw new Error(`${path}: ${r.name}'s link is unknown`);
    if (r.state === "error") errorReason(r.error?.reason ?? "");
  }
  const robots = raw.robots.map((r) =>
    r.script === undefined ? r : { ...r, script: parseScript(r.script, `${path}: ${r.name}`) },
  );
  const walk = raw.walk;
  if (
    walk !== undefined &&
    !(typeof walk.speedMps === "number" && walk.speedMps > 0 && Number.isInteger(walk.seed))
  ) {
    throw new Error(`${path}: "walk" needs a speedMps above 0 and a whole-number seed`);
  }
  return {
    mission: raw.mission,
    robots,
    ...(walk === undefined ? {} : { walk }),
    missionPath: join(dirname(resolve(path)), raw.mission),
  };
}

export interface FleetOptions {
  scene: Scene & { missionPath: string };
  /** host:port of robot-link. */
  target: string;
  /** The folder `pnpm dev:fleet` wrote: robots.json, root.pem, robots/<id>/{cert,key}.pem. */
  certs: string;
  /** Time per waypoint and per capture; default 8 s and 4 s. */
  waypointMs?: number;
  captureMs?: number;
  serverName?: string;
  /**
   * F-12: host:port of ingest. When set, every started robot uploads what its
   * script's upload steps capture; without it those steps do nothing.
   */
  ingest?: string;
  /** Where each robot keeps its files until they are verified; default a new temporary folder per robot. */
  uploadDir?: (robot: string) => string;
  log?: (message: string) => void;
  /** Called after every script step (F-43; tests count steps with it). */
  onStep?: (robot: string, index: number, action: Action, applied: boolean) => void;
  /** F-14a: a real pose graph for navigating robots to walk, and the map version to report. */
  graph?: WalkGraph;
  mapVersion?: number;
  /**
   * F-18a: every robot takes deliveries as a robot behind the shim does: it
   * announces the feature, holds these signing keys, reports this registry and
   * fetches from this ingest (host:port).
   */
  delivery?: { keys: Record<string, Uint8Array>; registry: MapRegistryEntry[]; ingest: string };
}

export interface RunningFleet {
  /** The started robots, by scene name. */
  robots: Map<string, SimRobot>;
  /** The started robots' scripts, by scene name (F-43). */
  scripts: Map<string, ScriptHandle>;
  /** The started robots' uploads, by scene name, when the fleet uploads (F-12). */
  uploads: Map<string, ScriptUploads>;
  /** The mission file name robots run. */
  missionName: string;
  stop(): Promise<void>;
}

/** Waits until `check` holds, polling every 100 ms. */
async function when(check: () => boolean, signal: { stopped: boolean }): Promise<void> {
  while (!check() && !signal.stopped) await new Promise((r) => setTimeout(r, 100));
}

/**
 * Starts the scene's robots against `target` and applies each robot's starting
 * state. A robot marked `start: false` is left unstarted.
 */
export async function runFleet(opts: FleetOptions): Promise<RunningFleet> {
  const manifest = JSON.parse(
    readFileSync(join(opts.certs, "robots.json"), "utf8"),
  ) as ManifestRobot[];
  const byName = new Map(manifest.map((m) => [m.name, m]));
  // The robot holds the file under its base name (a mission name has no path).
  const missionName = basename(opts.scene.missionPath);
  const content = readFileSync(opts.scene.missionPath, "utf8");
  const log = opts.log ?? ((message: string) => console.error(message));
  const signal = { stopped: false };
  const robots = new Map<string, SimRobot>();
  const scripts = new Map<string, ScriptHandle>();
  const uploads = new Map<string, ScriptUploads>();
  const missionUploads = new Map<string, MissionUploads>();

  for (const [index, spec] of opts.scene.robots.entries()) {
    if (spec.start === false) continue;
    const entry = byName.get(spec.name);
    if (!entry) throw new Error(`robots.json has no robot named ${spec.name}: run pnpm dev:fleet`);
    const files = {
      cert: join(opts.certs, "robots", entry.robotId, "cert.pem"),
      key: join(opts.certs, "robots", entry.robotId, "key.pem"),
      ca: join(opts.certs, "root.pem"),
    };
    const id = robotIdentity(readFileSync(files.cert));
    const loops = spec.state === "running" || spec.state === "paused";
    const robot: SimRobot = new SimRobot({
      target: opts.target,
      ...files,
      robotId: id.robotId,
      tenantId: id.tenantId,
      role: spec.role,
      inventory: [{ name: missionName, content }],
      waypointMs: opts.waypointMs ?? 8_000,
      captureMs: opts.captureMs ?? 4_000,
      ...(opts.serverName ? { serverName: opts.serverName } : {}),
      ...(opts.delivery === undefined
        ? {}
        : {
            delivery: {
              keys: opts.delivery.keys,
              registry: opts.delivery.registry,
              ingest: () => ingestClient(opts.delivery?.ingest ?? "", files, opts.serverName),
            },
          }),
      // F-14a: each robot walks the graph with its own seed.
      ...(opts.graph !== undefined && opts.mapVersion !== undefined
        ? {
            graph: opts.graph,
            mapVersion: opts.mapVersion,
            walk: {
              speedMps: opts.scene.walk?.speedMps ?? 0.8,
              seed: (opts.scene.walk?.seed ?? 1) + index,
            },
          }
        : {}),
      // Running robots start their mission again when it ends on its own, so
      // the running statuses last for a review (F-10 Technical Plan §11).
      onRunEnded: (result) => {
        if (!loops || signal.stopped || result !== MissionResult.MISSION_RESULT_DONE) return;
        setTimeout(() => {
          try {
            if (robot.state.activity === Activity.ACTIVITY_IDLE) robot.startManualRun(missionName);
          } catch (err) {
            log(`robot-sim ${spec.name}: ${(err as Error).message}`);
          }
        }, 0);
      },
      // F-18b: captures at a dispatched mission's stop measures are uploaded, and the
      // run's manifest is finished when the run ends (only with an ingest target).
      onCaptures: (runId, captures) => missionUploads.get(spec.name)?.captured(runId, captures),
      onRunClosed: (runId) => missionUploads.get(spec.name)?.closed(runId),
      log: (message) => log(`robot-sim ${spec.name}: ${message}`),
    });
    robots.set(spec.name, robot);
    if (opts.ingest) {
      // The robot's files are copies in its own folder, so VERIFIED never
      // deletes a committed fixture (F-12 §11).
      const dir =
        opts.uploadDir?.(spec.name) ?? mkdtempSync(join(tmpdir(), `robot-sim-${spec.name}-`));
      const name = spec.name;
      const scriptUploads = new ScriptUploads(
        new Uploader({
          target: opts.ingest,
          ...files,
          store: new FolderFileStore(dir),
          ...(opts.serverName ? { serverName: opts.serverName } : {}),
          log: (message) => log(`robot-sim ${name} upload: ${message}`),
        }),
      );
      uploads.set(name, scriptUploads);
      missionUploads.set(name, new MissionUploads(scriptUploads));
    }
    await robot.start();
    applyStart(robot, spec, missionName, signal);
    if (spec.script) {
      const name = spec.name;
      scripts.set(
        name,
        runScript(spec.script, {
          apply: (action) => {
            if (!signal.stopped) applyAction(robot, action, missionName, uploads.get(name));
          },
          log: (message) => log(`robot-sim ${name}: ${message}`),
          ...(opts.onStep
            ? { onStep: (index, action, applied) => opts.onStep?.(name, index, action, applied) }
            : {}),
        }),
      );
    }
  }
  return {
    robots,
    scripts,
    uploads,
    missionName,
    async stop() {
      signal.stopped = true;
      for (const script of scripts.values()) script.stop();
      await Promise.all([
        ...[...robots.values()].map((r) => r.stop()),
        ...[...uploads.values()].map((u) => u.uploader.stop()),
      ]);
    },
  };
}

/** Applies a scene robot's starting state to a started robot. */
function applyStart(
  robot: SimRobot,
  spec: SceneRobot,
  mission: string,
  signal: { stopped: boolean },
): void {
  if (spec.battery !== undefined || spec.charging !== undefined) {
    robot.setBattery(spec.battery ?? 80, spec.charging);
  }
  if (spec.link) {
    const type = LINKS[spec.link.type];
    if (type !== undefined) robot.setLink(type, spec.link.signal);
  }
  switch (spec.state) {
    case "idle":
      return;
    case "charging":
      robot.setActivity(Activity.ACTIVITY_CHARGING);
      return;
    case "navigating":
      robot.setActivity(Activity.ACTIVITY_NAVIGATING);
      return;
    case "maintenance":
      robot.setMaintenance(spec.maintenanceReason ?? "Maintenance (synthetic)");
      return;
    case "error":
      robot.latchError(errorReason(spec.error?.reason ?? "other"), spec.error?.message ?? "");
      return;
    case "running":
      robot.startManualRun(mission);
      return;
    case "paused":
      robot.startManualRun(mission);
      // Paused after its first waypoint, so it shows progress.
      void when(() => robot.state.reached >= 1, signal).then(() => {
        if (signal.stopped) return;
        try {
          robot.pauseRun();
        } catch {
          // The run ended or was stopped before its first waypoint: nothing to pause.
        }
      });
      return;
  }
}
