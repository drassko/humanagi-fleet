/**
 * Robot management (F-07, Technical Plan §2, §3, §7; plan item 23): the model
 * catalogue, and register, list, view, rename, move, revoke and retire at a
 * site. `robots.manage` is held by tenant admins and site managers at their
 * sites. Every handler loads the robot by ID and site in the same transaction
 * (`robotAtSite`), so a person never reaches a robot of another site.
 * F-08 adds the state read (`fleet.view`; design F-08 §8); F-10 adds presence v2
 * and the latest commands to it (F-10 Technical Plan §3.2).
 */
import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import { canAtSite } from "@humanagi/shared/access";
import type { LiveBus } from "@humanagi/shared/live";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Static } from "typebox";
import type { Query } from "../db/index.js";
import { ProblemError } from "../plugins/problem.js";
import {
  cancelOpenToken,
  endCurrentCertificate,
  listRobots,
  mapUniqueViolation,
  pgCode,
  robotAtSite,
  robotById,
  latestCommands,
  robotState,
  serverTime,
  toPresence,
  toRobot,
  type RobotStateRow,
} from "../robots/store.js";
import { decodeCursor, encodeCursor } from "./cursor.js";
import {
  MoveRobotBody,
  RegisterRobotBody,
  RobotListSchema,
  RobotModelListSchema,
  RobotParams,
  RobotPoseSchema,
  RobotSchema,
  RobotStateSchema,
  UpdateRobotBody,
} from "./robot-schemas.js";
import { DEFAULT_LIMIT, PageQuery, SiteParams } from "./schemas.js";

export interface RobotRouteOptions {
  bus: LiveBus;
  now: () => Date;
}

const manage = { name: "robots.manage" as const, level: "site" as const, siteParam: "siteId" };
const view = { name: "fleet.view" as const, level: "site" as const, siteParam: "siteId" };

function personOf(request: FastifyRequest): string {
  const id = request.principal?.personId;
  if (id === undefined) throw new Error("robot route without a person");
  return id;
}

function tenantOf(request: FastifyRequest): string {
  const id = request.principal?.tenantId;
  if (id === undefined || id === null) throw new Error("robot route without a tenant");
  return id;
}

/** Publishes `robot.certificate.changed` in the transaction; delivered on commit (F-09). */
async function certificateChanged(
  bus: LiveBus,
  q: Query,
  tenantId: string,
  siteId: string,
  robotId: string,
  now: Date,
): Promise<void> {
  await bus.publish(
    { v: 1, type: "robot.certificate.changed", tenantId, siteId, robotId, at: now.toISOString() },
    q,
  );
}

/**
 * A robot's name or legacy name without surrounding whitespace, so " Q-08 " is
 * the same name as "Q-08" (the unique index compares lower(name)); a name of
 * only whitespace is refused.
 */
function trimmedName(value: string, field: "name" | "legacyName"): string {
  const trimmed = value.trim();
  if (trimmed === "") throw new ProblemError("validation", `${field} is empty`);
  return trimmed;
}

/** The latest sample's pose for the state read; null when there is none. */
function poseOf(s: RobotStateRow): Static<typeof RobotPoseSchema> | null {
  if (s.pose_at === null || s.frame === null) return null;
  const at = s.pose_at.toISOString();
  const n = (v: number | null): number => v ?? 0;
  if (s.frame === "map")
    return {
      at,
      frame: "map",
      x: n(s.x_m),
      y: n(s.y_m),
      heading: n(s.heading_rad),
      mapVersion: Number(s.map_version ?? 0),
      confidence: n(s.confidence),
    };
  if (s.frame === "geo")
    return {
      at,
      frame: "geo",
      lat: n(s.latitude_deg),
      lon: n(s.longitude_deg),
      heading: n(s.heading_rad),
      accuracy: n(s.accuracy_m),
    };
  return { at, frame: "unknown" };
}

export function robotRoutes({ bus, now }: RobotRouteOptions) {
  return (app: FastifyInstance) => {
    const r = app.withTypeProvider<TypeBoxTypeProvider>();

    r.get(
      "/v1/robot-models",
      {
        config: { auth: { authority: "tenant" }, audit: "none" },
        schema: {
          summary: "The robot model catalogue",
          security: [{ consoleSession: [] }],
          response: { 200: RobotModelListSchema },
        },
      },
      (request) =>
        request.tenantTx(async (q) => {
          const rows = await q.query<{
            id: string;
            code: string;
            name: string;
            footprint_m: string[] | null;
            max_speed_mps: string | null;
            step_height_m: string | null;
            energy_profile: Record<string, unknown> | null;
            specs_status: "to_confirm" | "confirmed";
          }>(
            `SELECT id, code, name, footprint_m, max_speed_mps, step_height_m, energy_profile, specs_status
             FROM app.robot_models ORDER BY code`,
          );
          const num = (v: string | null) => (v === null ? null : Number(v));
          return rows.map((m) => ({
            id: m.id,
            code: m.code,
            name: m.name,
            footprintM: m.footprint_m === null ? null : m.footprint_m.map(Number),
            maxSpeedMps: num(m.max_speed_mps),
            stepHeightM: num(m.step_height_m),
            energyProfile: m.energy_profile,
            specsStatus: m.specs_status,
          }));
        }),
    );

    r.get(
      "/v1/sites/:siteId/robots",
      {
        config: { auth: { authority: "tenant", capability: manage }, audit: "none" },
        schema: {
          summary: "The robots at a site (retired robots are not listed)",
          security: [{ consoleSession: [] }],
          params: SiteParams,
          querystring: PageQuery,
          response: { 200: RobotListSchema },
        },
      },
      (request) =>
        request.tenantTx(async (q) => {
          const limit = request.query.limit ?? DEFAULT_LIMIT;
          const after =
            request.query.cursor === undefined ? null : decodeCursor(request.query.cursor);
          const rows = await listRobots(q, request.params.siteId, after, limit + 1);
          const at = now();
          const items = rows.slice(0, limit).map((row) => toRobot(row, at));
          const last = items.at(-1);
          return {
            items,
            nextCursor:
              rows.length > limit && last !== undefined ? encodeCursor(last.name, last.id) : null,
          };
        }),
    );

    r.post(
      "/v1/sites/:siteId/robots",
      {
        config: {
          auth: { authority: "tenant", capability: manage },
          audit: { action: "robots.robot.registered" },
        },
        schema: {
          summary: "Register a robot at a site",
          security: [{ consoleSession: [] }],
          params: SiteParams,
          body: RegisterRobotBody,
          response: { 201: RobotSchema },
        },
      },
      async (request, reply) => {
        const { siteId } = request.params;
        const b = request.body;
        const personId = personOf(request);
        const name = trimmedName(b.name, "name");
        const legacyName =
          b.legacyName === undefined ? null : trimmedName(b.legacyName, "legacyName");
        try {
          const robot = await request.tenantTx(async (q) => {
            const model = await q.query("SELECT id FROM app.robot_models WHERE id = $1", [
              b.modelId,
            ]);
            if (model.length === 0)
              throw new ProblemError("validation", "modelId is not a known model");
            const rows = await q.query<{ id: string }>(
              `INSERT INTO app.robots (tenant_id, site_id, name, model_id, hardware_serial, role, legacy_name, created_by)
               VALUES (app.current_tenant(), $1, $2, $3, $4, $5, $6, $7) RETURNING id`,
              [siteId, name, b.modelId, b.hardwareSerial, b.role, legacyName, personId],
            );
            const id = rows[0]?.id;
            if (id === undefined) throw new Error("robot insert returned no row");
            q.audit({
              action: "robots.robot.registered",
              target: { kind: "robot", id },
              details: { site_id: siteId, model_id: b.modelId, role: b.role },
            });
            return toRobot(await robotAtSite(q, siteId, id), now());
          });
          return await reply.code(201).send(robot);
        } catch (err) {
          return mapUniqueViolation(err);
        }
      },
    );

    r.get(
      "/v1/sites/:siteId/robots/:robotId",
      {
        config: { auth: { authority: "tenant", capability: manage }, audit: "none" },
        schema: {
          summary: "A robot at a site",
          security: [{ consoleSession: [] }],
          params: RobotParams,
          response: { 200: RobotSchema },
        },
      },
      (request) =>
        request.tenantTx(async (q) =>
          toRobot(await robotAtSite(q, request.params.siteId, request.params.robotId), now()),
        ),
    );

    r.get(
      "/v1/sites/:siteId/robots/:robotId/state",
      {
        config: { auth: { authority: "tenant", capability: view }, audit: "none" },
        schema: {
          summary: "A robot's current state, as robot-link reports it (F-08)",
          security: [{ consoleSession: [] }],
          params: RobotParams,
          response: { 200: RobotStateSchema },
        },
      },
      (request) =>
        request.tenantTx(async (q) => {
          const { siteId, robotId } = request.params;
          const s = await robotState(q, siteId, robotId);
          return {
            ...toPresence(s),
            serverTime: (await serverTime(q)).toISOString(),
            online: s.online,
            missionResult: s.mission_result,
            errorMessage: s.error_message,
            pose: poseOf(s),
            latestCommands: await latestCommands(q, robotId),
          };
        }),
    );

    r.patch(
      "/v1/sites/:siteId/robots/:robotId",
      {
        config: {
          auth: { authority: "tenant", capability: manage },
          audit: { action: "robots.robot.updated" },
        },
        schema: {
          summary: "Rename a robot, or set its legacy name",
          security: [{ consoleSession: [] }],
          params: RobotParams,
          body: UpdateRobotBody,
          response: { 200: RobotSchema },
        },
      },
      async (request) => {
        const { siteId, robotId } = request.params;
        const b = request.body;
        const name = b.name === undefined ? null : trimmedName(b.name, "name");
        const legacyName =
          b.legacyName === undefined || b.legacyName === null
            ? b.legacyName
            : trimmedName(b.legacyName, "legacyName");
        try {
          return await request.tenantTx(async (q) => {
            await robotAtSite(q, siteId, robotId, true);
            await q.query(
              `UPDATE app.robots SET
                 name = coalesce($2, name),
                 legacy_name = CASE WHEN $3::boolean THEN $4 ELSE legacy_name END
               WHERE id = $1`,
              [robotId, name, legacyName !== undefined, legacyName ?? null],
            );
            const fields: ("name" | "legacy_name")[] = [];
            if (b.name !== undefined) fields.push("name");
            if (b.legacyName !== undefined) fields.push("legacy_name");
            q.audit({
              action: "robots.robot.updated",
              target: { kind: "robot", id: robotId },
              details: { fields },
            });
            return toRobot(await robotAtSite(q, siteId, robotId), now());
          });
        } catch (err) {
          return mapUniqueViolation(err);
        }
      },
    );

    // The destination site needs robots.manage too, checked here against the
    // grants of this request (the declaration checks the source site only).
    r.post(
      "/v1/sites/:siteId/robots/:robotId/move",
      {
        config: {
          auth: { authority: "tenant", capability: manage },
          audit: { action: "robots.robot.moved" },
        },
        schema: {
          summary: "Move a robot to another site (it keeps its certificate)",
          security: [{ consoleSession: [] }],
          params: RobotParams,
          body: MoveRobotBody,
          response: { 200: RobotSchema },
        },
      },
      async (request) => {
        const { siteId, robotId } = request.params;
        const { toSiteId } = request.body;
        if (toSiteId === siteId)
          throw new ProblemError("validation", "the robot is already at that site");
        try {
          return await request.tenantTx(async (q, grants) => {
            if (!canAtSite(grants, "robots.manage", toSiteId)) throw new ProblemError("forbidden");
            const site = await q.query("SELECT id FROM app.sites WHERE id = $1", [toSiteId]);
            if (site.length === 0) throw new ProblemError("not-found");
            await robotAtSite(q, siteId, robotId, true);
            await q.query("UPDATE app.robots SET site_id = $2 WHERE id = $1", [robotId, toSiteId]);
            q.audit({
              action: "robots.robot.moved",
              target: { kind: "robot", id: robotId },
              details: { from_site_id: siteId, to_site_id: toSiteId },
            });
            // F-14a: pages watching either site re-read; robot-link reloads its
            // cache, so stored positions carry the new site within about a second.
            const tenantId = tenantOf(request);
            const at = now().toISOString();
            for (const s of [siteId, toSiteId]) {
              await bus.publish({ v: 1, type: "robot.moved", tenantId, siteId: s, robotId, at }, q);
            }
            return toRobot(await robotAtSite(q, toSiteId, robotId), now());
          });
        } catch (err) {
          if (pgCode(err) === "23503") throw new ProblemError("not-found");
          throw err;
        }
      },
    );

    r.post(
      "/v1/sites/:siteId/robots/:robotId/revoke",
      {
        config: {
          auth: { authority: "tenant", capability: manage },
          audit: { action: "robots.certificate.revoked" },
        },
        schema: {
          summary: "Revoke a robot's certificate (no second factor: it only reduces access)",
          security: [{ consoleSession: [] }],
          params: RobotParams,
          response: { 200: RobotSchema },
        },
      },
      (request) => {
        const { siteId, robotId } = request.params;
        const personId = personOf(request);
        const tenantId = tenantOf(request);
        return request.tenantTx(async (q) => {
          await robotAtSite(q, siteId, robotId, true);
          const certificateId = await endCurrentCertificate(q, robotId, "revoked", personId);
          const cancelled = await cancelOpenToken(q, robotId, personId);
          if (certificateId === null && cancelled === null) {
            throw new ProblemError(
              "validation",
              "the robot has no certificate or open token to revoke",
            );
          }
          if (certificateId !== null) {
            q.audit({
              action: "robots.certificate.revoked",
              target: { kind: "robot", id: robotId },
              details: { certificate_id: certificateId, cancelled_token_id: cancelled },
            });
          } else if (cancelled !== null) {
            q.audit({
              action: "robots.token.cancelled",
              target: { kind: "robot", id: robotId },
              details: { token_id: cancelled },
            });
          }
          await certificateChanged(bus, q, tenantId, siteId, robotId, now());
          return toRobot(await robotAtSite(q, siteId, robotId), now());
        });
      },
    );

    r.post(
      "/v1/sites/:siteId/robots/:robotId/retire",
      {
        config: {
          auth: { authority: "tenant", capability: manage },
          audit: { action: "robots.robot.retired" },
        },
        schema: {
          summary: "Retire a robot: its certificate ends, its serial number and name are freed",
          security: [{ consoleSession: [] }],
          params: RobotParams,
          response: { 200: RobotSchema },
        },
      },
      (request) => {
        const { siteId, robotId } = request.params;
        const personId = personOf(request);
        const tenantId = tenantOf(request);
        return request.tenantTx(async (q) => {
          await robotAtSite(q, siteId, robotId, true);
          const certificateId = await endCurrentCertificate(q, robotId, "retired", personId);
          await cancelOpenToken(q, robotId, personId);
          await q.query(
            `UPDATE app.robots SET retired_at = now(), retired_by = $2, site_id = NULL,
               site_name_at_retire = (SELECT s.name FROM app.sites s WHERE s.id = $3)
             WHERE id = $1`,
            [robotId, personId, siteId],
          );
          q.audit({
            action: "robots.robot.retired",
            target: { kind: "robot", id: robotId },
            details: { site_id: siteId, certificate_id: certificateId },
          });
          await certificateChanged(bus, q, tenantId, siteId, robotId, now());
          // F-11 (Technical Plan §4.4): the retire trigger ended the robot's kit
          // attachment in this transaction (now() is the transaction's time).
          const detached = await q.query(
            `SELECT 1 FROM app.sensor_attachments
             WHERE robot_id = $1 AND detach_reason = 'robot_retired' AND detached_at = now()`,
            [robotId],
          );
          if (detached.length > 0) {
            await bus.publish(
              {
                v: 1,
                type: "robot.sensors.changed",
                tenantId,
                siteId,
                robotId,
                at: now().toISOString(),
              },
              q,
            );
          }
          const row = await robotById(q, robotId);
          if (row === undefined) throw new Error("retired robot vanished");
          return toRobot(row, now());
        });
      },
    );
  };
}
