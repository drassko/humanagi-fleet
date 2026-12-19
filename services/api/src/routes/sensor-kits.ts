/**
 * Sensor kits on robots (F-11, Technical Plan §6–§7): read a robot's kit
 * (`fleet.view`), list the tenant's pool, attach and detach (`robots.manage`
 * at the site). Attaching and detaching go only through the definer functions
 * `app.attach_sensor_kit` and `app.detach_sensor_kit`, which take the tenant
 * and person from the session; the tenant role cannot write the tables.
 */
import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import type { Descriptor, SensorPlatformType } from "@humanagi/sensor-schema";
import type { LiveBus } from "@humanagi/shared/live";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { Type, type Static } from "typebox";
import type { Query } from "../db/index.js";
import { hasHint } from "../db/platform.js";
import { ProblemError, type ProblemSlug } from "../plugins/problem.js";
import { pgCode, pgConstraint } from "../robots/store.js";
import { decodeCursor, encodeCursor } from "./cursor.js";
import { RobotParams } from "./robot-schemas.js";
import { DEFAULT_LIMIT, PageQuery, SiteParams, Timestamp, Uuid } from "./schemas.js";

export interface SensorKitRouteOptions {
  bus: LiveBus;
  now: () => Date;
}

const manage = { name: "robots.manage" as const, level: "site" as const, siteParam: "siteId" };
const view = { name: "fleet.view" as const, level: "site" as const, siteParam: "siteId" };

const TypeRef = Type.Object(
  {
    id: Type.String(),
    major: Type.Integer(),
    version: Type.String(),
    model: Type.Union([Type.String(), Type.Null()]),
  },
  { additionalProperties: false },
);

const SlotView = Type.Object(
  {
    slot: Type.String(),
    sensorUnitId: Type.Union([Uuid, Type.Null()]),
    sensorType: Type.Union([
      Type.Object(
        { id: Type.String(), major: Type.Integer(), version: Type.String() },
        { additionalProperties: false },
      ),
      Type.Null(),
    ]),
    vendor: Type.Union([Type.String(), Type.Null()]),
    model: Type.Union([Type.String(), Type.Null()]),
    identifierKind: Type.Union([
      Type.Literal("vendor_serial"),
      Type.Literal("asset_tag"),
      Type.Null(),
    ]),
    identifier: Type.Union([Type.String(), Type.Null()]),
    dataKinds: Type.Array(Type.String()),
    calibrationRecordedAt: Type.Union([Type.String(), Type.Null()]),
    modelUnconfirmed: Type.Boolean(),
    mountUnconfirmed: Type.Boolean(),
  },
  { additionalProperties: false },
);

export const SensorKitViewSchema = Type.Object(
  {
    attachmentId: Uuid,
    assignmentId: Uuid,
    attachedAt: Timestamp,
    attachedBy: Type.Union([Type.String(), Type.Null()]),
    label: Type.String(),
    platformType: TypeRef,
    slots: Type.Array(SlotView),
  },
  { additionalProperties: false },
);
export type SensorKitView = Static<typeof SensorKitViewSchema>;

export const PoolItemSchema = Type.Object(
  {
    assignmentId: Uuid,
    label: Type.String(),
    platformType: Type.Object(
      { id: Type.String(), major: Type.Integer(), model: Type.Union([Type.String(), Type.Null()]) },
      { additionalProperties: false },
    ),
    robotModels: Type.Array(Type.String()),
    assignedAt: Timestamp,
  },
  { additionalProperties: false },
);

const PoolSchema = Type.Object(
  { items: Type.Array(PoolItemSchema), nextCursor: Type.Union([Type.String(), Type.Null()]) },
  { additionalProperties: false },
);

const AttachBody = Type.Object({ assignmentId: Uuid }, { additionalProperties: false });

/** The problem each `humanagi:` hint of the tenant functions stands for. */
const HINT_PROBLEMS: Record<string, ProblemSlug> = {
  "humanagi:not-found": "not-found",
  "humanagi:assignment-not-current": "assignment-not-current",
  "humanagi:already-attached": "already-attached",
  "humanagi:robot-has-kit": "robot-has-kit",
  "humanagi:kit-model-mismatch": "kit-model-mismatch",
  "humanagi:not-attached": "not-attached",
};

/** The problem a concurrent attach's unique violation stands for (Technical Plan §4.4). */
const UNIQUE_PROBLEMS: Record<string, ProblemSlug> = {
  sensor_attachments_one_per_assignment: "already-attached",
  sensor_attachments_one_per_robot: "robot-has-kit",
};

/** Maps a tenant function's error to its problem; other errors pass through. */
export function sensorKitProblem(err: unknown): ProblemSlug | null {
  if (pgCode(err) === "23505") {
    const constraint = pgConstraint(err);
    return typeof constraint === "string" ? (UNIQUE_PROBLEMS[constraint] ?? null) : null;
  }
  for (const [hint, slug] of Object.entries(HINT_PROBLEMS)) if (hasHint(err, hint)) return slug;
  return null;
}

async function mapped<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    const slug = sensorKitProblem(err);
    if (slug !== null) throw new ProblemError(slug);
    throw err;
  }
}

interface Snapshot {
  platformType: { id: string; major: number };
  label: string;
  slots: {
    slot: string;
    sensorUnitId: string;
    sensorType: { id: string; major: number };
    vendor: string | null;
    identifierKind: "vendor_serial" | "asset_tag";
    identifier: string;
    calibration: { recordedAt?: string } | null;
  }[];
}

/** The highest stored minor of each (id, major) a set of snapshots names. */
async function catalogueFor(
  q: Query,
  refs: readonly { id: string; major: number }[],
): Promise<Map<string, { version: string; body: Descriptor }>> {
  if (refs.length === 0) return new Map();
  const rows = await q.query<{ id: string; major: number; version: string; body: Descriptor }>(
    `SELECT DISTINCT ON (d.id, d.major) d.id, d.major, d.version, d.body
     FROM app.sensor_descriptors d
     JOIN unnest($1::text[], $2::int[]) AS r(id, major) ON r.id = d.id AND r.major = d.major
     ORDER BY d.id, d.major, d.minor DESC`,
    [refs.map((r) => r.id), refs.map((r) => r.major)],
  );
  return new Map(rows.map((r) => [`${r.id}@${r.major}`, { version: r.version, body: r.body }]));
}

const covered = (unconfirmed: readonly string[], pointer: string) =>
  unconfirmed.some((u) => pointer === u || pointer.startsWith(`${u}/`));

async function kitView(q: Query, robotId: string): Promise<SensorKitView | null> {
  const rows = await q.query<{
    attachment_id: string;
    assignment_id: string;
    attached_at: Date;
    attached_by_name: string | null;
    snapshot: Snapshot;
  }>(
    `WITH people AS (SELECT out_person_id, out_name FROM app.tenant_people())
     SELECT a.id AS attachment_id, a.assignment_id, a.attached_at, p.out_name AS attached_by_name,
            s.snapshot
     FROM app.sensor_attachments a
     JOIN app.sensor_platform_assignments s ON s.id = a.assignment_id
     LEFT JOIN people p ON p.out_person_id = a.attached_by
     WHERE a.robot_id = $1 AND a.detached_at IS NULL`,
    [robotId],
  );
  const row = rows[0];
  if (row === undefined) return null;
  const snap = row.snapshot;
  const catalogue = await catalogueFor(q, [
    snap.platformType,
    ...snap.slots.map((s) => s.sensorType),
  ]);
  const kitType = catalogue.get(`${snap.platformType.id}@${snap.platformType.major}`);
  const kitBody = kitType?.body.kind === "SensorPlatformType" ? kitType.body : null;
  const layout: SensorPlatformType["slots"] =
    kitBody?.slots ??
    snap.slots.map((s) => ({
      slot: s.slot,
      sensorType: s.sensorType,
      mount: { parent: null, pose: null },
    }));
  return {
    attachmentId: row.attachment_id,
    assignmentId: row.assignment_id,
    attachedAt: row.attached_at.toISOString(),
    attachedBy: row.attached_by_name,
    label: snap.label,
    platformType: {
      id: snap.platformType.id,
      major: snap.platformType.major,
      version: kitType?.version ?? `${snap.platformType.major}.0`,
      model: kitBody?.model ?? null,
    },
    slots: layout.map((slotDef, index) => {
      const held = snap.slots.find((s) => s.slot === slotDef.slot);
      const mountUnconfirmed =
        kitBody !== null && covered(kitBody.unconfirmed, `/slots/${index}/mount`);
      if (held === undefined) {
        return {
          slot: slotDef.slot,
          sensorUnitId: null,
          sensorType: null,
          vendor: null,
          model: null,
          identifierKind: null,
          identifier: null,
          dataKinds: [],
          calibrationRecordedAt: null,
          modelUnconfirmed: false,
          mountUnconfirmed,
        };
      }
      const type = catalogue.get(`${held.sensorType.id}@${held.sensorType.major}`);
      const body = type?.body.kind === "SensorType" ? type.body : null;
      return {
        slot: held.slot,
        sensorUnitId: held.sensorUnitId,
        sensorType: {
          id: held.sensorType.id,
          major: held.sensorType.major,
          version: type?.version ?? `${held.sensorType.major}.0`,
        },
        vendor: held.vendor,
        model: body?.model ?? null,
        identifierKind: held.identifierKind,
        identifier: held.identifier,
        dataKinds: [...new Set(body?.outputs.map((o) => o.dataKind) ?? [])],
        calibrationRecordedAt: held.calibration?.recordedAt ?? null,
        modelUnconfirmed: body === null || covered(body.unconfirmed, "/model"),
        mountUnconfirmed,
      };
    }),
  };
}

function tenantOf(request: FastifyRequest): string {
  const id = request.principal?.tenantId;
  if (id === undefined || id === null) throw new Error("sensor kit route without a tenant");
  return id;
}

async function sensorsChanged(
  bus: LiveBus,
  q: Query,
  tenantId: string,
  siteId: string,
  robotId: string,
  now: Date,
): Promise<void> {
  await bus.publish(
    { v: 1, type: "robot.sensors.changed", tenantId, siteId, robotId, at: now.toISOString() },
    q,
  );
}

export function sensorKitRoutes({ bus, now }: SensorKitRouteOptions) {
  return (app: FastifyInstance) => {
    const r = app.withTypeProvider<TypeBoxTypeProvider>();

    r.get(
      "/v1/sites/:siteId/robots/:robotId/sensor-kit",
      {
        config: { auth: { authority: "tenant", capability: view }, audit: "none" },
        schema: {
          summary: "The sensor kit attached to a robot, or null",
          security: [{ consoleSession: [] }],
          params: RobotParams,
          response: { 200: Type.Union([SensorKitViewSchema, Type.Null()]) },
        },
      },
      (request) =>
        request.tenantTx(async (q) => {
          const { siteId, robotId } = request.params;
          const found = await q.query("SELECT 1 FROM app.robots WHERE id = $1 AND site_id = $2", [
            robotId,
            siteId,
          ]);
          if (found.length === 0) throw new ProblemError("not-found");
          return kitView(q, robotId);
        }),
    );

    r.get(
      "/v1/sites/:siteId/sensor-kits/pool",
      {
        config: { auth: { authority: "tenant", capability: manage }, audit: "none" },
        schema: {
          summary: "The tenant's sensor kits that are on no robot (tenant-wide)",
          security: [{ consoleSession: [] }],
          params: SiteParams,
          querystring: PageQuery,
          response: { 200: PoolSchema },
        },
      },
      (request) =>
        request.tenantTx(async (q) => {
          const limit = request.query.limit ?? DEFAULT_LIMIT;
          const after =
            request.query.cursor === undefined ? null : decodeCursor(request.query.cursor);
          const rows = await q.query<{ id: string; snapshot: Snapshot; assigned_at: Date }>(
            `SELECT s.id, s.snapshot, s.assigned_at FROM app.sensor_platform_assignments s
             WHERE s.withdrawn_at IS NULL
               AND NOT EXISTS (SELECT 1 FROM app.sensor_attachments a
                               WHERE a.assignment_id = s.id AND a.detached_at IS NULL)
               AND ($1::text IS NULL OR (s.snapshot->>'label', s.id) > ($1, $2::uuid))
             ORDER BY s.snapshot->>'label', s.id
             LIMIT $3`,
            [after?.[0] ?? null, after?.[1] ?? null, limit + 1],
          );
          const page = rows.slice(0, limit);
          const catalogue = await catalogueFor(
            q,
            page.map((row) => row.snapshot.platformType),
          );
          const items = page.map((row) => {
            const t = row.snapshot.platformType;
            const body = catalogue.get(`${t.id}@${t.major}`)?.body;
            const kit = body?.kind === "SensorPlatformType" ? body : null;
            return {
              assignmentId: row.id,
              label: row.snapshot.label,
              platformType: { id: t.id, major: t.major, model: kit?.model ?? null },
              robotModels: kit?.robotModels ?? [],
              assignedAt: row.assigned_at.toISOString(),
            };
          });
          const last = items.at(-1);
          return {
            items,
            nextCursor:
              rows.length > limit && last !== undefined
                ? encodeCursor(last.label, last.assignmentId)
                : null,
          };
        }),
    );

    r.put(
      "/v1/sites/:siteId/robots/:robotId/sensor-kit",
      {
        config: {
          auth: { authority: "tenant", capability: manage },
          audit: { action: "sensors.platform_unit.attached" },
        },
        schema: {
          summary: "Attach a sensor kit from the pool to a robot (a repeat changes nothing)",
          security: [{ consoleSession: [] }],
          params: RobotParams,
          body: AttachBody,
          response: { 200: SensorKitViewSchema },
        },
      },
      (request) => {
        const { siteId, robotId } = request.params;
        const { assignmentId } = request.body;
        const tenantId = tenantOf(request);
        return request.tenantTx(async (q) => {
          const rows = await mapped(() =>
            q.query<{ out_created: boolean }>(
              "SELECT out_attachment_id, out_created FROM app.attach_sensor_kit($1::uuid, $2::uuid, $3::uuid)",
              [siteId, robotId, assignmentId],
            ),
          );
          if (rows[0]?.out_created === true) {
            q.audit({
              action: "sensors.platform_unit.attached",
              target: { kind: "robot", id: robotId },
              details: { assignment_id: assignmentId, site_id: siteId },
            });
            await sensorsChanged(bus, q, tenantId, siteId, robotId, now());
          }
          const kit = await kitView(q, robotId);
          if (kit === null) throw new Error("attached kit vanished");
          return kit;
        });
      },
    );

    r.delete(
      "/v1/sites/:siteId/robots/:robotId/sensor-kit",
      {
        config: {
          auth: { authority: "tenant", capability: manage },
          audit: { action: "sensors.platform_unit.detached" },
        },
        schema: {
          summary: "Detach a robot's sensor kit; the kit returns to the pool",
          security: [{ consoleSession: [] }],
          params: RobotParams,
          response: { 204: { description: "Detached", type: "null" } },
        },
      },
      async (request, reply) => {
        const { siteId, robotId } = request.params;
        const tenantId = tenantOf(request);
        await request.tenantTx(async (q) => {
          const rows = await mapped(() =>
            q.query<{ assignment_id: string }>(
              "SELECT app.detach_sensor_kit($1::uuid, $2::uuid) AS assignment_id",
              [siteId, robotId],
            ),
          );
          // detach_sensor_kit raises not-attached rather than answer nothing.
          const assignmentId = rows[0]?.assignment_id;
          if (assignmentId === undefined) throw new Error("detach_sensor_kit returned no row");
          q.audit({
            action: "sensors.platform_unit.detached",
            target: { kind: "robot", id: robotId },
            details: { assignment_id: assignmentId, reason: "detached" },
          });
          await sensorsChanged(bus, q, tenantId, siteId, robotId, now());
        });
        return reply.code(204).send(null);
      },
    );
  };
}
