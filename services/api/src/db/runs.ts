/**
 * Dispatched runs as the console reads them (F-18a design §7). Under
 * humanagi_tenant_rw inside a tenant transaction. Only route dispatches
 * (`origin = 'dispatch'`) are listed (F18a-D18).
 */
import type { Static } from "typebox";
import { ProblemError } from "../plugins/problem.js";
import type { RunSchema } from "../routes/dispatch-schemas.js";
import type { Query } from "./audited-tx.js";

export type RunView = Static<typeof RunSchema>;

interface RunRow {
  id: string;
  robot_id: string;
  mission_status: RunView["missionStatus"];
  mission_reason: string | null;
  mission_ended_at: Date | null;
  data_status: RunView["dataStatus"];
  route_id: string;
  route_name: string;
  route_version: number;
  map_id: string;
  map_version: number;
  thermal_range: string | null;
  sent: unknown;
  dispatched_by: string;
  dispatched_by_name: string | null;
  created_at: Date;
  delivery_state: "offered" | "written" | "rejected" | "expired" | null;
  delivery_reason: string | null;
  delivery_deadline: Date | null;
  version_on_robot: number | null;
}

const RUN_SELECT = `
  SELECT r.id, r.robot_id, r.mission_status, r.mission_reason, r.mission_ended_at, r.data_status,
         rv.route_id, rt.name AS route_name, rv.number AS route_version, mv.map_id,
         mv.number AS map_version, r.thermal_range, r.sent, r.dispatched_by,
         p.out_name AS dispatched_by_name, r.created_at,
         d.state AS delivery_state, d.reason AS delivery_reason, d.deadline AS delivery_deadline,
         (SELECT mv2.number FROM app.deliveries d2
            JOIN app.mission_runs r2 ON r2.id = d2.run_id
            JOIN app.map_versions mv2 ON mv2.id = r2.map_version_id
          WHERE d2.robot_id = r.robot_id AND d2.state = 'written' AND mv2.map_id = mv.map_id
          ORDER BY d2.answered_at DESC LIMIT 1) AS version_on_robot
  FROM app.mission_runs r
  JOIN app.route_versions rv ON rv.id = r.route_version_id
  JOIN app.routes rt ON rt.id = rv.route_id
  JOIN app.map_versions mv ON mv.id = r.map_version_id
  LEFT JOIN app.deliveries d ON d.run_id = r.id
  LEFT JOIN app.tenant_people() p ON p.out_person_id = r.dispatched_by`;

function view(r: RunRow): RunView {
  return {
    id: r.id,
    robotId: r.robot_id,
    missionStatus: r.mission_status,
    missionReason: r.mission_reason,
    missionEndedAt: r.mission_ended_at?.toISOString() ?? null,
    dataStatus: r.data_status,
    routeId: r.route_id,
    routeName: r.route_name,
    routeVersion: r.route_version,
    mapVersion: r.map_version,
    thermalRange: r.thermal_range,
    delivery:
      r.delivery_state === null || r.delivery_deadline === null
        ? null
        : {
            state: r.delivery_state,
            reason: r.delivery_reason,
            deadline: r.delivery_deadline.toISOString(),
          },
    versionOnRobot: r.version_on_robot,
    sent: r.sent,
    dispatchedBy: { personId: r.dispatched_by, name: r.dispatched_by_name },
    createdAt: r.created_at.toISOString(),
  };
}

export async function getRun(q: Query, siteId: string, runId: string): Promise<RunView> {
  const rows = await q.query<RunRow>(
    `${RUN_SELECT} WHERE r.id = $1 AND r.site_id = $2 AND r.origin = 'dispatch'`,
    [runId, siteId],
  );
  const row = rows[0];
  if (row === undefined) throw new ProblemError("not-found", "No such run.");
  return view(row);
}

/** Newest first; `before` is the opaque cursor's (created_at, id). */
export async function listRuns(
  q: Query,
  siteId: string,
  o: { robotId?: string; active?: boolean; before?: { at: string; id: string }; limit: number },
): Promise<RunView[]> {
  const params: unknown[] = [siteId];
  let where = "r.site_id = $1 AND r.origin = 'dispatch'";
  if (o.robotId !== undefined) {
    params.push(o.robotId);
    where += ` AND r.robot_id = $${params.length}`;
  }
  if (o.active !== undefined) {
    where += o.active
      ? " AND r.mission_status IN ('dispatched', 'running', 'paused')"
      : " AND r.mission_status NOT IN ('dispatched', 'running', 'paused')";
  }
  if (o.before !== undefined) {
    params.push(o.before.at, o.before.id);
    where += ` AND (r.created_at, r.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`;
  }
  params.push(o.limit);
  const rows = await q.query<RunRow>(
    `${RUN_SELECT} WHERE ${where} ORDER BY r.created_at DESC, r.id DESC LIMIT $${params.length}`,
    params,
  );
  return rows.map(view);
}
