/**
 * Route dispatch (F-18a design §5): the checks, the compile and the signed
 * offer, and the one audited transaction that stores a dispatched run, its
 * delivery and the file bytes. Under humanagi_tenant_rw inside a tenant
 * transaction; `robot-link` carries the offer and the command from there.
 *
 * Table grants with row-level security (author decision, 2027-01-01): `api`
 * inserts the run, the delivery and the file bytes itself.
 */
import { createHash, randomUUID } from "node:crypto";
import { DeliveryFileRole, DeliveryManifest, DeliveryOffer } from "@humanagi/proto";
import bindings from "@humanagi/sensor-schema/legacy-bindings.json" with { type: "json" };
import { canonicalJson } from "@humanagi/shared/canonical-json";
import { dispatchRequestHash } from "@humanagi/shared/commands";
import type { LiveBus } from "@humanagi/shared/live";
import {
  canonicalHash,
  generateGraphFile,
  type EdgeSettingsEntry,
} from "@humanagi/shared/maps/editor";
import {
  compileMission,
  type CompiledMission,
  type CompilePoi,
  type CompileRefusal,
  type CompileSlot,
  type RegistryEntry,
} from "@humanagi/shared/missions";
import type { StoredLeg } from "@humanagi/shared/routes";
import { ProblemError } from "../plugins/problem.js";
import type { SigningKeyOrMissing } from "../signing/key.js";
import type { Query } from "./audited-tx.js";
import { readPois, versionDocument } from "./map-editor.js";
import { routeValidity } from "./routes.js";
import { anchorsOf, versionTables, type TablesCache } from "./route-tables.js";
import { catalogueFor, RUN_LEVEL_PARAMS } from "./sensor-catalogue.js";

/** The dispatch command's time-to-live (proto README: 30 s for dispatch). */
export const DISPATCH_TTL_MS = 30_000;
/** How long the robot has to fetch and write the files (§5). */
export const DELIVERY_DEADLINE_MS = 120_000;
/** The delivery feature's name on `robot_presence.features` (Hello field 7). */
export const DELIVERY_FEATURE = "delivery_v1";

/** The refusal codes of §5, in check order (§7's table). */
export type RefusalCode =
  | "robot_not_in_site"
  | "robot_retired"
  | "robot_offline"
  | "robot_software"
  | "no_signing_key"
  | "model_mismatch"
  | "no_kit"
  | "run_active"
  | "no_map"
  | "map_replaced"
  | "needs_replan"
  | "evaluating"
  | "tables_building"
  | "tables_too_large"
  | "tables_failed"
  | "no_point_cloud"
  | "node_missing"
  | "aim_out_of_range"
  | "aim_unsupported"
  | "aim_unknown_model"
  | "slot_unsupported"
  | "signing_unavailable";

export interface Refusal {
  code: RefusalCode;
  detail: string;
  /** The open dispatched run, for `run_active`. */
  runId?: string;
  /** The stop and node, for `node_missing`; the POI, for the aim refusals. */
  nodeId?: number;
  stop?: number;
  poiId?: string;
}

export interface ThermalChoice {
  values: string[];
  default: string;
}

export interface DispatchCheck {
  refusals: Refusal[];
  thermalRange: ThermalChoice | null;
  /** The site's current version of the route's Map, when it has one. */
  mapVersion: number | null;
  /** The map version whose graph the robot last received for a run (latest written delivery). */
  versionOnRobot: number | null;
}

interface Ctx {
  tenantId: string;
  siteId: string;
  routeId: string;
  number: number;
  robotId: string;
  cache: TablesCache;
  signingKey: SigningKeyOrMissing | undefined;
}

interface Prepared {
  runId: string;
  routeVersionId: string;
  mapVersionId: string;
  mapVersionNumber: number;
  assignmentId: string;
  compiled: CompiledMission;
  graphBytes: Uint8Array;
  missionName: string;
  /** F-18b §6: Hello's agent kind from presence, copied to the run (rule 7 of the POI fold). */
  agentKind: string | null;
}

const refusal = (code: RefusalCode, detail: string, extra: Partial<Refusal> = {}): Refusal => ({
  code,
  detail,
  ...extra,
});

/** The robot's version on robot for a Map: the latest written delivery's run's map version. */
async function versionOnRobot(q: Query, robotId: string, mapId: string): Promise<number | null> {
  const rows = await q.query<{ number: number }>(
    `SELECT mv.number FROM app.deliveries d
     JOIN app.mission_runs r ON r.id = d.run_id
     JOIN app.map_versions mv ON mv.id = r.map_version_id
     WHERE d.robot_id = $1 AND d.state = 'written' AND mv.map_id = $2
     ORDER BY d.answered_at DESC LIMIT 1`,
    [robotId, mapId],
  );
  return rows[0]?.number ?? null;
}

/** The kit's slots as the compiler needs them, and the thermal range choice. */
async function kitSlots(
  q: Query,
  platformType: { id: string; major: number },
): Promise<{ slots: Map<string, CompileSlot>; thermal: ThermalChoice | null }> {
  const platforms = await catalogueFor(q, [platformType]);
  const platform = platforms.get(`${platformType.id}@${platformType.major}`)?.body;
  const slots = new Map<string, CompileSlot>();
  if (platform === undefined || platform.kind !== "SensorPlatformType")
    return { slots, thermal: null };
  const body = platform;
  const types = await catalogueFor(
    q,
    body.slots.map((s) => s.sensorType),
  );
  let thermal: ThermalChoice | null = null;
  const map = bindings.bindings as Record<string, string>;
  for (const s of body.slots) {
    const key = `${s.sensorType.id}@${s.sensorType.major}`;
    const entry = types.get(key)?.body;
    const legacySensor = map[key];
    if (entry === undefined || entry.kind !== "SensorType" || legacySensor === undefined) continue;
    const type = entry;
    const poi = type.actions.find((a) => a.scope === "poi");
    if (poi === undefined) continue;
    const opens = type.actions.find((a) => a.scope === "run" && a.session?.role === "opens");
    const closes = type.actions.find((a) => a.scope === "run" && a.session?.role === "closes");
    const runLevel = RUN_LEVEL_PARAMS[key] ?? [];
    const range = poi.params?.["thermal_range"];
    const isThermal = runLevel.includes("thermal_range") && range !== undefined;
    if (isThermal && range.values !== undefined) {
      thermal = {
        values: range.values.map((v) => `${v}`),
        default: typeof range.default === "string" ? range.default : `${range.values[0] ?? ""}`,
      };
    }
    slots.set(s.slot, {
      sensorTypeId: s.sensorType.id,
      major: s.sensorType.major,
      legacySensor,
      poiAction: poi.id,
      ...(opens !== undefined && closes !== undefined
        ? { session: { opens: opens.id, closes: closes.id } }
        : {}),
      runLevel,
      thermal: isThermal,
    });
  }
  return { slots, thermal };
}

function compileRefusal(r: CompileRefusal): Refusal {
  if (r.code === "node_missing") {
    return refusal(
      "node_missing",
      r.stop === null
        ? `The mission cannot be built: node ${r.nodeId} is not in the current map version.`
        : `The mission cannot be built: stop ${r.stop} uses node ${r.nodeId}, which the current map version does not have.`,
      { nodeId: r.nodeId, ...(r.stop === null ? {} : { stop: r.stop }) },
    );
  }
  if (r.code === "no_point_cloud") {
    return refusal("no_point_cloud", "The robot does not list this map's point cloud.");
  }
  if (r.code === "aim_unknown_model") {
    return refusal(
      "aim_unknown_model",
      `The mission cannot be built: POI "${r.poiName}" has an aim, and this robot model has no aim conversion.`,
      { poiId: r.poiId },
    );
  }
  if (r.code === "slot_unsupported") {
    return refusal(
      "slot_unsupported",
      `The mission cannot be built: POI "${r.poiName}" captures with slot ${r.slot}, which this robot's kit cannot capture with in today's mission format.`,
      { poiId: r.poiId },
    );
  }
  return refusal(
    r.code,
    r.code === "aim_unsupported"
      ? `The mission cannot be built: POI "${r.poiName}" needs a body tilt, which this robot model cannot do.`
      : `The mission cannot be built: POI "${r.poiName}" aims the gimbal outside this robot's limits.`,
    { poiId: r.poiId },
  );
}

/**
 * Runs §5's checks in order and, when they pass, compiles the mission. A refusal
 * stops at the first failing group, except that every compile refusal is listed.
 */
async function prepare(
  q: Query,
  c: Ctx,
  thermalRange: string | undefined,
): Promise<{ check: DispatchCheck; prepared?: Prepared }> {
  const refusals: Refusal[] = [];
  const done = (extra: Partial<DispatchCheck> = {}) => ({
    check: { refusals, thermalRange: null, mapVersion: null, versionOnRobot: null, ...extra },
  });

  const version = (
    await q.query<{
      id: string;
      route_name: string;
      site_id: string;
      robot_model: string;
      map_id: string;
      stops: { poiId: string; nodeId: number }[];
      legs: StoredLeg[];
    }>(
      `SELECT rv.id, r.name AS route_name, r.site_id, rv.robot_model, mv.map_id, rv.stops, rv.legs
       FROM app.route_versions rv
       JOIN app.routes r ON r.id = rv.route_id
       JOIN app.map_versions mv ON mv.id = rv.map_version_id
       WHERE rv.route_id = $1 AND rv.number = $2`,
      [c.routeId, c.number],
    )
  )[0];
  if (version === undefined || version.site_id !== c.siteId) {
    throw new ProblemError("not-found", "No such route version.");
  }

  // 1. The robot belongs to the site and is not retired.
  const robot = (
    await q.query<{
      site_id: string | null;
      retired_at: Date | null;
      model: string;
      online: boolean;
      features: string[] | null;
      signing_key_ids: string[] | null;
      run_id: string | null;
      activity: string | null;
      agent_kind: string | null;
    }>(
      `SELECT r.site_id, r.retired_at, m.code AS model,
              coalesce(p.connected AND p.online_until > now(), false) AS online,
              p.features, p.signing_key_ids, p.run_id, p.activity, p.agent_kind
       FROM app.robots r
       JOIN app.robot_models m ON m.id = r.model_id
       LEFT JOIN app.robot_presence p ON p.robot_id = r.id
       WHERE r.id = $1`,
      [c.robotId],
    )
  )[0];
  if (robot === undefined || robot.site_id !== c.siteId) {
    refusals.push(refusal("robot_not_in_site", "The robot is not in this site."));
    return done();
  }
  if (robot.retired_at !== null) {
    refusals.push(refusal("robot_retired", "The robot is retired."));
    return done();
  }
  const onRobot = await versionOnRobot(q, c.robotId, version.map_id);
  // 2. Online, and software that takes deliveries.
  if (!robot.online) {
    refusals.push(refusal("robot_offline", "The robot is offline."));
    return done({ versionOnRobot: onRobot });
  }
  if (!(robot.features ?? []).includes(DELIVERY_FEATURE)) {
    refusals.push(
      refusal(
        "robot_software",
        "The robot's software is too old for dispatch from the route planner.",
      ),
    );
    return done({ versionOnRobot: onRobot });
  }
  // 3. The robot holds the platform's signing key.
  const keyId =
    c.signingKey !== undefined && !("missing" in c.signingKey) ? c.signingKey.keyId : null;
  if (keyId !== null && !(robot.signing_key_ids ?? []).includes(keyId)) {
    refusals.push(refusal("no_signing_key", "The robot does not hold the platform's signing key."));
    return done({ versionOnRobot: onRobot });
  }
  // 4. The route version's robot model.
  if (robot.model !== version.robot_model) {
    refusals.push(
      refusal(
        "model_mismatch",
        `This route was planned for ${version.robot_model} robots; the robot is a ${robot.model}.`,
      ),
    );
    return done({ versionOnRobot: onRobot });
  }
  // 5. A sensor kit is attached (F-12 needs the assignment).
  const kit = (
    await q.query<{ assignment_id: string; type_id: string | null; type_major: number | null }>(
      `SELECT a.assignment_id, s.snapshot -> 'platformType' ->> 'id' AS type_id,
              (s.snapshot -> 'platformType' ->> 'major')::int AS type_major
       FROM app.sensor_attachments a
       JOIN app.sensor_platform_assignments s ON s.id = a.assignment_id
       WHERE a.robot_id = $1 AND a.detached_at IS NULL`,
      [c.robotId],
    )
  )[0];
  if (kit === undefined || kit.type_id === null || kit.type_major === null) {
    refusals.push(refusal("no_kit", "The robot has no sensor kit attached."));
    return done({ versionOnRobot: onRobot });
  }
  const { slots, thermal } = await kitSlots(q, { id: kit.type_id, major: kit.type_major });
  // 6. Not busy: presence shows no run and an idle robot, and no open dispatched run.
  const open = (
    await q.query<{ id: string }>(
      `SELECT id FROM app.mission_runs
       WHERE robot_id = $1 AND origin = 'dispatch' AND mission_status IN ('dispatched', 'running', 'paused')`,
      [c.robotId],
    )
  )[0];
  const activity = robot.activity ?? "idle";
  if (open !== undefined || robot.run_id !== null || !["idle", "charging"].includes(activity)) {
    refusals.push(
      refusal(
        "run_active",
        "The robot is already on a run.",
        open === undefined ? {} : { runId: open.id },
      ),
    );
    return done({ versionOnRobot: onRobot, thermalRange: thermal });
  }
  // 7. The route's Map has a current published version and was not replaced.
  const map = (
    await q.query<{
      current_version_id: string | null;
      replaced_by_map_id: string | null;
      robot_map_id: string | null;
      number: number | null;
      edge_settings: EdgeSettingsEntry[] | null;
      canonical: Buffer | null;
      window: number | null;
    }>(
      `SELECT m.current_version_id, m.replaced_by_map_id, m.robot_map_id::text AS robot_map_id,
              v.number, v.edge_settings, v.graph_canonical_sha256 AS canonical,
              (v.graph_header ->> 'next_node_id')::int AS window
       FROM app.maps m LEFT JOIN app.map_versions v ON v.id = m.current_version_id
       WHERE m.id = $1`,
      [version.map_id],
    )
  )[0];
  if (map === undefined || map.replaced_by_map_id !== null) {
    refusals.push(refusal("map_replaced", "This route's map was replaced."));
    return done({ versionOnRobot: onRobot, thermalRange: thermal });
  }
  if (map.current_version_id === null || map.number === null || map.canonical === null) {
    refusals.push(refusal("no_map", "This route's map has no published version."));
    return done({ versionOnRobot: onRobot, thermalRange: thermal });
  }
  const base = { versionOnRobot: onRobot, thermalRange: thermal, mapVersion: map.number };
  // 8. Validity on that version is `valid`.
  const validity = await routeValidity(q, c.cache, c.tenantId, version.id, map.current_version_id);
  if (validity.state !== "valid") {
    const code: RefusalCode =
      validity.state === "needs_replan"
        ? "needs_replan"
        : validity.state === "evaluating"
          ? "evaluating"
          : validity.state === "map_replaced"
            ? "map_replaced"
            : validity.state === "no_map"
              ? "no_map"
              : (validity.detail ?? "").includes("1,000 nodes")
                ? "tables_too_large"
                : (validity.detail ?? "").includes("failed")
                  ? "tables_failed"
                  : "tables_building";
    refusals.push(
      refusal(
        code,
        validity.detail ?? `The route is ${validity.state} on map version ${map.number}.`,
      ),
    );
    return done(base);
  }
  const tables = await versionTables(q, c.cache, c.tenantId, c.siteId, map.number);
  if (tables.kind !== "ready") {
    refusals.push(refusal("tables_building", "The map version's travel tables are not ready."));
    return done(base);
  }
  // 9 and 10. The registry lists the point cloud; the compile succeeds.
  const registry = (
    await q.query<{ entries: RegistryEntry[] }>(
      "SELECT entries FROM app.robot_map_registries WHERE robot_id = $1",
      [c.robotId],
    )
  )[0];
  const pois = new Map<string, CompilePoi>(
    (await readPois(q, map.current_version_id)).map((p) => [
      p.poiId,
      {
        id: p.poiId,
        name: p.name,
        nodeId: p.nodeId,
        aim: p.aim,
        tasks: Object.fromEntries(
          Object.entries(p.tasks ?? {}).map(([slot, t]) => [
            slot,
            { action: t.action, effective: t.effective },
          ]),
        ),
      },
    ]),
  );
  const nodeIds = new Set(
    (
      await q.query<{ node_id: number }>(
        "SELECT node_id FROM app.route_nodes WHERE version_id = $1",
        [map.current_version_id],
      )
    ).map((n) => n.node_id),
  );
  const doc = await versionDocument(q, c.siteId, map.number);
  const graphBytes = generateGraphFile(doc, {
    versionId: map.current_version_id,
    mapId: version.map_id,
    nextNodeId: map.window ?? 0,
    edgeSettings: map.edge_settings ?? [],
  });
  if (!Buffer.from(await canonicalHash(graphBytes), "hex").equals(map.canonical)) {
    throw new ProblemError(
      "dispatch-refused",
      "The regenerated graph file doesn't match the published version. Nothing was sent.",
      [
        {
          code: "graph_mismatch",
          detail: "The regenerated graph file doesn't match the published version.",
        },
      ],
    );
  }
  const runId = randomUUID();
  const missionName = `${version.route_name} r${c.number}`;
  const result = compileMission({
    runId,
    missionName,
    robotModel: robot.model,
    thermalRange: thermalRange ?? thermal?.default ?? null,
    stops: version.stops.map((s) => ({ nodeId: s.nodeId, poiId: s.poiId ?? null })),
    legs: version.legs.map((l) => ({ nodes: l.nodes, anchors: anchorsOf(tables.tables, l.nodes) })),
    versionNodeIds: nodeIds,
    pois,
    slots,
    robotMapId: map.robot_map_id ?? "",
    registry: registry?.entries ?? [],
    graph: { bytes: graphBytes, mapId: version.map_id, versionNumber: map.number },
  });
  if (!result.ok) {
    refusals.push(...result.refusals.map(compileRefusal));
    return done(base);
  }
  // 11. The signing key is installed.
  if (c.signingKey === undefined || "missing" in c.signingKey) {
    refusals.push(refusal("signing_unavailable", "The platform's signing key is not installed."));
    return done(base);
  }
  return {
    check: { refusals, ...base },
    prepared: {
      runId,
      routeVersionId: version.id,
      mapVersionId: map.current_version_id,
      mapVersionNumber: map.number,
      assignmentId: kit.assignment_id,
      compiled: result.mission,
      graphBytes,
      missionName,
      agentKind: robot.agent_kind,
    },
  };
}

/** The dispatch check: the refusals that apply now, and the choices (§7). */
export async function dispatchCheck(q: Query, c: Ctx): Promise<DispatchCheck> {
  return (await prepare(q, c, undefined)).check;
}

export interface DispatchRequest extends Ctx {
  requestId: string;
  thermalRange?: string;
  personId: string;
  correlationId: string;
  bus: LiveBus;
  now: Date;
}

/** SHA-256 of the dispatch request's own body, for idempotence (§5). */
function bodyHash(r: DispatchRequest): Buffer {
  return createHash("sha256")
    .update(
      canonicalJson({
        routeId: r.routeId,
        number: r.number,
        robotId: r.robotId,
        thermalRange: r.thermalRange ?? null,
      }),
    )
    .digest();
}

const sha256 = (bytes: Uint8Array): Buffer => createHash("sha256").update(bytes).digest();

/**
 * A route dispatch (§5). A repeat of the same request returns its run before
 * any check; a repeat with another body is a conflict. Otherwise the checks run,
 * and one audited transaction stores the run, the delivery and the bytes.
 */
export async function dispatch(
  q: Query,
  r: DispatchRequest,
): Promise<{ runId: string; repeated: boolean }> {
  const hash = bodyHash(r);
  const existing = (
    await q.query<{ run_id: string; request_body_hash: Buffer }>(
      "SELECT run_id, request_body_hash FROM app.deliveries WHERE request_id = $1",
      [r.requestId],
    )
  )[0];
  if (existing !== undefined) {
    if (!existing.request_body_hash.equals(hash))
      throw new ProblemError("dispatch-request-conflict");
    return { runId: existing.run_id, repeated: true };
  }
  // Serialises dispatches to one robot: the open-run check and the insert see the same state.
  await q.query("SELECT id FROM app.robots WHERE id = $1 FOR UPDATE", [r.robotId]);
  const { check, prepared } = await prepare(q, r, r.thermalRange);
  if (check.refusals.length > 0 || prepared === undefined) throw refusalProblem(check.refusals);
  if (
    r.thermalRange !== undefined &&
    check.thermalRange !== null &&
    !check.thermalRange.values.includes(r.thermalRange)
  ) {
    throw new ProblemError(
      "validation",
      `thermalRange must be one of ${check.thermalRange.values.join(", ")}`,
    );
  }
  const key = r.signingKey;
  if (key === undefined || "missing" in key) throw new ProblemError("signing-unavailable");
  const m = prepared.compiled;
  const runId = prepared.runId;
  const deliveryId = randomUUID();
  const commandId = randomUUID();
  const files = [
    { role: "mission", name: m.missionName, size: m.missionBytes.length, sha256: m.missionSha256 },
    { role: "graph", name: m.graphName, size: prepared.graphBytes.length, sha256: m.graphSha256 },
  ];
  const manifest = DeliveryManifest.encode({
    deliveryId,
    runId,
    robotId: r.robotId,
    files: files.map((f) => ({
      role:
        f.role === "mission"
          ? DeliveryFileRole.DELIVERY_FILE_ROLE_MISSION
          : DeliveryFileRole.DELIVERY_FILE_ROLE_GRAPH,
      name: f.name,
      size: BigInt(f.size),
      sha256: Buffer.from(f.sha256, "hex"),
    })),
  }).finish();
  const offer = encodeOffer(manifest, key.sign(manifest), key.keyId);
  const commandHash = dispatchRequestHash(r.robotId, {
    commandId,
    issuedAt: r.now,
    ttlMs: DISPATCH_TTL_MS,
    revision: m.missionSha256,
    runId,
    missionName: m.missionName,
  });
  const dispatched = q.audit({
    action: "missions.run.dispatched",
    target: { kind: "mission_run", id: runId },
    details: {
      site_id: r.siteId,
      robot_id: r.robotId,
      route_version_id: prepared.routeVersionId,
      map_version_id: prepared.mapVersionId,
      delivery_id: deliveryId,
      command_id: commandId,
      ...(m.sent.thermalRange === null ? {} : { thermal_range: m.sent.thermalRange }),
      mission_sha256: m.missionSha256,
      graph_sha256: m.graphSha256,
      key_id: key.keyId,
    },
  });
  const requested = q.audit({
    action: "robots.command.issued",
    stage: "requested",
    target: { kind: "robot", id: r.robotId },
    details: { command_id: commandId, verb: "dispatch", ttl_ms: DISPATCH_TTL_MS },
  });
  q.afterAudit(async (tail) => {
    for (const [bytes, digest] of [
      [m.missionBytes, m.missionSha256],
      [prepared.graphBytes, m.graphSha256],
    ] as const) {
      await tail.query(
        `INSERT INTO app.delivery_files (tenant_id, sha256, size, bytes)
         VALUES (app.current_tenant(), $1, $2, $3) ON CONFLICT (tenant_id, sha256) DO NOTHING`,
        [Buffer.from(digest, "hex"), bytes.length, Buffer.from(bytes)],
      );
    }
    await tail.query(
      `INSERT INTO app.mission_runs (id, tenant_id, site_id, robot_id, robot_run_id, origin,
         assignment_id, mission_status, route_version_id, map_version_id, thermal_range,
         mission_sha256, sent, dispatched_by, agent_kind)
       VALUES ($1, app.current_tenant(), $2, $3, $1, 'dispatch', $4, 'dispatched', $5, $6, $7, $8, $9, $10, $11)`,
      [
        runId,
        r.siteId,
        r.robotId,
        prepared.assignmentId,
        prepared.routeVersionId,
        prepared.mapVersionId,
        m.sent.thermalRange,
        sha256(m.missionBytes),
        JSON.stringify(m.sent),
        r.personId,
        prepared.agentKind,
      ],
    );
    await tail.query(
      `INSERT INTO app.deliveries (id, tenant_id, site_id, robot_id, run_id, request_id,
         request_body_hash, files, offer, command_id, command_request_hash, correlation_id,
         requested_seq, dispatched_seq, dispatched_by, deadline)
       VALUES ($1, app.current_tenant(), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
      [
        deliveryId,
        r.siteId,
        r.robotId,
        runId,
        r.requestId,
        hash,
        JSON.stringify(files),
        Buffer.from(offer),
        commandId,
        commandHash,
        r.correlationId,
        tail.seqOf(requested).toString(),
        tail.seqOf(dispatched).toString(),
        r.personId,
        new Date(r.now.getTime() + DELIVERY_DEADLINE_MS),
      ],
    );
  });
  const at = r.now.toISOString();
  await r.bus.publish(
    {
      v: 1,
      type: "robot.delivery.queued",
      tenantId: r.tenantId,
      siteId: r.siteId,
      robotId: r.robotId,
      at,
    },
    q,
  );
  await r.bus.publish(
    {
      v: 1,
      type: "site.run.changed",
      tenantId: r.tenantId,
      siteId: r.siteId,
      robotId: r.robotId,
      missionRunId: runId,
      at,
    },
    q,
  );
  return { runId, repeated: false };
}

/**
 * The problem a refused dispatch answers (§7): 409 `run-active` and 503
 * `signing-unavailable` when the first refusal is theirs, else 422
 * `dispatch-refused` with every refusal in check order as `errors[]`.
 */
export function refusalProblem(refusals: readonly Refusal[]): ProblemError {
  const first = refusals[0];
  if (first?.code === "run_active") return new ProblemError("run-active", first.detail);
  if (first?.code === "signing_unavailable")
    return new ProblemError("signing-unavailable", first.detail);
  return new ProblemError(
    "dispatch-refused",
    first?.detail ?? "The route cannot be dispatched.",
    refusals.map((x) => ({ code: x.code, detail: x.detail })),
  );
}

/** The encoded DeliveryOffer (Envelope field 30's body), as stored and sent. */
function encodeOffer(manifest: Uint8Array, signature: Uint8Array, keyId: string): Uint8Array {
  return DeliveryOffer.encode({ manifest, signature, keyId }).finish();
}
