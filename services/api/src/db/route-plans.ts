/**
 * Route plan requests and reads (F-16 TP §8; plan item 23). A request is
 * checked, supersedes the person's pending plans at the site, passes the caps,
 * enqueues one `plan.route` job and inserts the plan row, all in one tenant
 * transaction under an install-wide advisory lock, so two requests never both
 * pass a cap that only one fits under. A refusal rolls everything back.
 */
import { randomUUID } from "node:crypto";
import { enqueue } from "@humanagi/db";
import { viaProblemMessage, viaProblems, type RoutePlanRequest } from "@humanagi/shared/routes";
import { ProblemError } from "../plugins/problem.js";
import type { Query } from "./index.js";

/** Why a plan request's transaction needs no audit row (NO_AUDIT_ROUTES). */
export const PLAN_REQUEST_EXEMPT = {
  auditExempt: "a plan is a short-lived proposal, neither a command nor a configuration change",
} as const;

/** A plan job never claimed within 60 s expires; the sweep closes its plan as busy (TP §8). */
export const PLAN_JOB_EXPIRE_S = 60;
/** Requests one person may make in 60 s, across sites, superseded ones included (TP §8 step 3). */
export const PERSON_PLANS_PER_MINUTE = 6;

export interface PlanCaps {
  /** Queued and active plan.route jobs allowed install-wide (`planning-busy`). */
  maxPending: number;
  /** The same for one tenant (`too-many-pending-plans`). */
  maxPendingTenant: number;
}

/**
 * Whether the pairs ("a before b") form a cycle. Kahn's algorithm: a cycle
 * leaves nodes that never reach in-degree zero.
 */
export function hasCycle(pairs: readonly (readonly [string, string])[]): boolean {
  const out = new Map<string, string[]>();
  const indegree = new Map<string, number>();
  for (const [a, b] of pairs) {
    out.set(a, [...(out.get(a) ?? []), b]);
    indegree.set(a, indegree.get(a) ?? 0);
    indegree.set(b, (indegree.get(b) ?? 0) + 1);
  }
  const ready = [...indegree].filter(([, d]) => d === 0).map(([k]) => k);
  let seen = 0;
  while (ready.length > 0) {
    const k = ready.pop() as string;
    seen += 1;
    for (const next of out.get(k) ?? []) {
      const d = (indegree.get(next) ?? 0) - 1;
      indegree.set(next, d);
      if (d === 0) ready.push(next);
    }
  }
  return seen < indegree.size;
}

/**
 * The checks that need no database (TP §8 step 1): duplicates, pairs outside
 * the stops, cycles (a pair of one POI with itself is a cycle of one).
 */
export function checkStops(body: RoutePlanRequest): void {
  const ids = body.stops.map((s) => s.poiId.toLowerCase());
  if (new Set(ids).size !== ids.length) throw new ProblemError("duplicate-stop");
  const pairs = (body.order.pairs ?? []).map(
    ([a, b]) => [a.toLowerCase(), b.toLowerCase()] as const,
  );
  const known = new Set(ids);
  if (pairs.some(([a, b]) => !known.has(a) || !known.has(b))) {
    throw new ProblemError("pair-not-in-stops");
  }
  if (hasCycle(pairs)) throw new ProblemError("order-has-cycle");
  // F-17b TP §6: via-points only on a locked leg; pairs and locks are not combined.
  const end = body.end;
  if (
    body.stops.some((s) => (s.via ?? []).length > 0 && s.locked !== true) ||
    (end !== undefined && (end.via ?? []).length > 0 && end.locked !== true)
  ) {
    throw new ProblemError("via-without-lock");
  }
  if (pairs.length > 0 && hasLocks(body)) throw new ProblemError("pairs-with-locks");
}

/** Whether a request carries any lock or via-point (F-17b TP §6). */
export function hasLocks(request: Pick<RoutePlanRequest, "stops" | "end">): boolean {
  const end = request.end;
  if (end !== undefined && (end.locked === true || (end.via ?? []).length > 0)) return true;
  return request.stops.some((s) => s.locked === true || (s.via ?? []).length > 0);
}

/**
 * F-17b TP §6 step 2: each leg's via-points against its ends (the version's
 * nodes were checked above, so every via is known). A first-row via needs the
 * start: the worker's default home is not known here.
 */
export function checkVias(body: RoutePlanRequest, nodeOf: Map<string, number>): void {
  const known = (): boolean => true;
  let prev: number | null = body.start?.nodeId ?? null;
  body.stops.forEach((s, i) => {
    const here = nodeOf.get(s.poiId.toLowerCase()) ?? null;
    const via = s.via ?? [];
    if (i === 0 && via.length > 0 && body.start === undefined) {
      throw new ProblemError("invalid-via", "A via-point on the first leg needs the start dock.");
    }
    const problem = viaProblems(known, prev, via, here);
    if (problem !== null) throw new ProblemError("invalid-via", viaProblemMessage(problem, via));
    prev = here;
  });
  const endVia = body.end?.via ?? [];
  const problem = viaProblems(known, prev, endVia, body.end?.nodeId ?? null);
  if (problem !== null) throw new ProblemError("invalid-via", viaProblemMessage(problem, endVia));
}

export interface PlanRequestInput {
  siteId: string;
  personId: string;
  body: RoutePlanRequest;
  caps: PlanCaps;
}

/** Runs TP §8 steps 1–5 in the caller's tenant transaction; returns the new plan's id. */
export async function requestPlan(q: Query, input: PlanRequestInput): Promise<string> {
  const { siteId, personId, body, caps } = input;
  await q.query(
    "SELECT pg_advisory_xact_lock(hashtextextended('humanagi.routes.plan-request', 0))",
  );

  // 1. The version, the robot model, the start and end nodes, the stops.
  const current = await q.query<{ map_id: string; version_id: string; number: number }>(
    `SELECT m.id AS map_id, v.id AS version_id, v.number
       FROM app.site_maps s JOIN app.maps m ON m.id = s.current_map_id
       JOIN app.map_versions v ON v.id = m.current_version_id
      WHERE s.site_id = $1`,
    [siteId],
  );
  const version = current[0];
  if (version === undefined || version.number !== body.mapVersion) {
    throw new ProblemError(
      "map-not-current",
      version === undefined
        ? "The site has no map yet."
        : `Version ${body.mapVersion} is not the site's current version (${version.number}).`,
    );
  }
  const models = await q.query<{ id: string }>("SELECT id FROM app.robot_models WHERE code = $1", [
    body.robotModel,
  ]);
  const model = models[0];
  if (model === undefined) throw new ProblemError("unknown-robot-model");
  const vias = [...body.stops.flatMap((s) => s.via ?? []), ...(body.end?.via ?? [])];
  const ends = [body.start?.nodeId, body.end?.nodeId, ...vias].filter(
    (n): n is number => n !== undefined,
  );
  if (ends.length > 0) {
    const found = await q.query<{ node_id: number }>(
      "SELECT node_id FROM app.route_nodes WHERE version_id = $1 AND node_id = ANY($2::int[])",
      [version.version_id, ends],
    );
    const have = new Set(found.map((r) => r.node_id));
    if (ends.some((n) => !have.has(n))) throw new ProblemError("unknown-node");
  }
  checkStops(body);
  const poiIds = body.stops.map((s) => s.poiId.toLowerCase());
  const placed = await q.query<{ poi_id: string; node_id: number }>(
    "SELECT poi_id, node_id FROM app.map_pois WHERE version_id = $1 AND poi_id = ANY($2::uuid[])",
    [version.version_id, poiIds],
  );
  if (placed.length !== poiIds.length) throw new ProblemError("poi-not-in-version");
  checkVias(body, new Map(placed.map((r) => [r.poi_id.toLowerCase(), r.node_id])));

  // 2. The person's pending plans at the site are superseded (no live event: they asked anew).
  await q.query(
    `UPDATE app.route_plans SET state = 'failed', reason = 'superseded', finished_at = now()
      WHERE requested_by = $1 AND site_id = $2 AND state = 'pending'`,
    [personId, siteId],
  );

  // 3. The caps, counted before this request's job and row exist.
  const recent = await q.query<{ n: number }>(
    `SELECT count(*)::integer AS n FROM app.route_plans
      WHERE requested_by = $1 AND requested_at > now() - interval '60 seconds'`,
    [personId],
  );
  const depth = await q.query<{ tenant: number; install: number }>(
    `SELECT app.job_queue_depth_tenant('plan.route') AS tenant,
            app.job_queue_depth('plan.route') AS install`,
  );
  if ((recent[0]?.n ?? 0) >= PERSON_PLANS_PER_MINUTE) {
    throw new ProblemError(
      "too-many-pending-plans",
      "You asked for many plans in the last minute.",
    );
  }
  if ((depth[0]?.tenant ?? 0) >= caps.maxPendingTenant) {
    throw new ProblemError("too-many-pending-plans", "Your organisation has many plans waiting.");
  }
  if ((depth[0]?.install ?? 0) >= caps.maxPending) throw new ProblemError("planning-busy");

  // 4. The job, then 5. the row that names it.
  const planId = randomUUID();
  const jobId = await enqueue(q, "plan.route", { planId }, { expireInSeconds: PLAN_JOB_EXPIRE_S });
  if (jobId === null) throw new Error("plan.route enqueue returned no job");
  await q.query(
    `INSERT INTO app.route_plans (id, tenant_id, site_id, map_id, version_id, robot_model_id,
       requested_by, request, state, job_id)
     VALUES ($1, app.current_tenant(), $2, $3, $4, $5, $6, $7, 'pending', $8)`,
    [
      planId,
      siteId,
      version.map_id,
      version.version_id,
      model.id,
      personId,
      JSON.stringify(body),
      jobId,
    ],
  );
  return planId;
}

export interface PlanView {
  id: string;
  siteId: string;
  mapId: string;
  versionId: string;
  robotModel: string;
  state: "pending" | "ok" | "ok_with_warnings" | "infeasible" | "failed";
  reason: string | null;
  detail: { code: string } | null;
  request: Record<string, unknown>;
  result: Record<string, unknown> | null;
  requestedBy: { personId: string; name: string | null };
  requestedAt: string;
  finishedAt: string | null;
}

interface PlanRow {
  id: string;
  site_id: string;
  map_id: string;
  version_id: string;
  robot_model: string;
  state: PlanView["state"];
  reason: string | null;
  detail: { code: string } | null;
  request: Record<string, unknown>;
  result: Record<string, unknown> | null;
  requested_by: string;
  requested_by_name: string | null;
  requested_at: Date;
  finished_at: Date | null;
}

/** A plan at the site; not-found otherwise. */
export async function planOf(q: Query, siteId: string, planId: string): Promise<PlanView> {
  const rows = await q.query<PlanRow>(
    `SELECT r.id, r.site_id, r.map_id, r.version_id, m.code AS robot_model, r.state, r.reason,
            r.detail, r.request, r.result, r.requested_by, p.out_name AS requested_by_name,
            r.requested_at, r.finished_at
       FROM app.route_plans r
       JOIN app.robot_models m ON m.id = r.robot_model_id
       LEFT JOIN app.tenant_people() p ON p.out_person_id = r.requested_by
      WHERE r.id = $1 AND r.site_id = $2`,
    [planId, siteId],
  );
  const r = rows[0];
  if (r === undefined) throw new ProblemError("not-found");
  if (engineOutdated(r)) {
    // F-17b TP §6: an old worker ignored the locks; the row is not changed.
    return { ...viewOf(r), state: "failed", reason: "engine_outdated", detail: null, result: null };
  }
  return viewOf(r);
}

/** A finished plan whose request has locks but whose result does not say it honoured them. */
function engineOutdated(r: PlanRow): boolean {
  if (r.state !== "ok" && r.state !== "ok_with_warnings" && r.state !== "infeasible") return false;
  const engine = (r.result?.["engine"] ?? {}) as { chains?: unknown };
  return engine.chains !== true && hasLocks(r.request as unknown as RoutePlanRequest);
}

function viewOf(r: PlanRow): PlanView {
  return {
    id: r.id,
    siteId: r.site_id,
    mapId: r.map_id,
    versionId: r.version_id,
    robotModel: r.robot_model,
    state: r.state,
    reason: r.reason,
    detail: r.detail,
    request: r.request,
    result: r.result,
    requestedBy: { personId: r.requested_by, name: r.requested_by_name },
    requestedAt: r.requested_at.toISOString(),
    finishedAt: r.finished_at === null ? null : r.finished_at.toISOString(),
  };
}
