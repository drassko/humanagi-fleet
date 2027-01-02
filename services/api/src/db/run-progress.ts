/**
 * A dispatched run's POI progress (F-18b §2, §5): the facts read in one tenant
 * transaction (humanagi_tenant_rw, RLS scopes every table), then the shared
 * pure fold. Nothing is written.
 */
import {
  foldRunProgress,
  type AgentKind,
  type DataStatus,
  type MissionStatus,
  type RunProgress,
} from "@humanagi/shared/missions/progress";
import type { Query } from "./audited-tx.js";
import { getRun } from "./runs.js";

interface RunFacts {
  mission_status: MissionStatus;
  mission_reason: string | null;
  mission_ended_at: Date | null;
  data_status: DataStatus;
  agent_kind: AgentKind | null;
  stops: { poiId: string; nodeId: number }[];
  map_version_id: string;
  robot_graph_id: string | null;
  now: Date;
}

export async function getRunProgress(
  q: Query,
  siteId: string,
  runId: string,
): Promise<RunProgress> {
  // The run's existence and the 404: the same rule as the run read.
  await getRun(q, siteId, runId);
  const run = (
    await q.query<RunFacts>(
      `SELECT r.mission_status, r.mission_reason, r.mission_ended_at, r.data_status, r.agent_kind,
              rv.stops, r.map_version_id, m.robot_graph_id::text AS robot_graph_id, now() AS now
       FROM app.mission_runs r
       JOIN app.route_versions rv ON rv.id = r.route_version_id
       JOIN app.map_versions mv ON mv.id = r.map_version_id
       JOIN app.maps m ON m.id = mv.map_id
       WHERE r.id = $1 AND r.site_id = $2 AND r.origin = 'dispatch'`,
      [runId, siteId],
    )
  )[0];
  if (run === undefined) throw new Error("the run read returned a run the facts read did not");
  const names = await q.query<{ poi_id: string; name: string }>(
    `SELECT poi_id, name FROM app.map_pois WHERE version_id = $1 AND poi_id = ANY($2::uuid[])`,
    [run.map_version_id, run.stops.map((s) => s.poiId)],
  );
  const nameOf = new Map(names.map((n) => [n.poi_id, n.name]));
  const captures = await q.query<{
    id: string;
    poi_ref: string | null;
    slot: string;
    state: "listed" | "verified" | "lost";
    lost_reason: string | null;
  }>(`SELECT id, poi_ref, slot, state, lost_reason FROM app.captures WHERE run_id = $1`, [runId]);
  const skips = await q.query<{
    skip_id: string;
    poi_ref: string | null;
    slot: string | null;
    reason: string;
  }>(`SELECT skip_id, poi_ref, slot, reason FROM app.run_skips WHERE run_id = $1`, [runId]);
  const manifests = (
    await q.query<{ n: string; last: Date | null }>(
      `SELECT count(*)::text AS n, max(accepted_at) AS last FROM app.run_manifests WHERE run_id = $1`,
      [runId],
    )
  )[0];
  return foldRunProgress({
    runId,
    stops: run.stops.map((s) => ({
      poiId: s.poiId,
      nodeId: s.nodeId,
      poiName: nameOf.get(s.poiId) ?? null,
    })),
    mapGraphId: run.robot_graph_id,
    captures: captures.map((c) => ({
      id: c.id,
      poiRef: c.poi_ref,
      slot: c.slot,
      state: c.state,
      lostReason: c.lost_reason,
    })),
    skips: skips.map((k) => ({
      skipId: k.skip_id,
      poiRef: k.poi_ref,
      slot: k.slot,
      reason: k.reason,
    })),
    missionStatus: run.mission_status,
    missionReason: run.mission_reason,
    dataStatus: run.data_status,
    agentKind: run.agent_kind,
    missionEndedAt: run.mission_ended_at?.toISOString() ?? null,
    manifestAccepted: Number(manifests?.n ?? "0") > 0,
    lastManifestAt: manifests?.last?.toISOString() ?? null,
    computedAt: run.now.toISOString(),
  });
}
