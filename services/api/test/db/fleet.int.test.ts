// Synthetic test data (CLAUDE.md §5.2): tenants, sites, people, robots and presence; not real data.
// The fleet read against PostgreSQL (F-10 Technical Plan §3.1, plan item 9):
// the site set from the grants, siteId and robotId, the bound, retired and
// never-connected robots, the latest stop with its issuer, no position, and
// no robot of another tenant.
import { randomUUID } from "node:crypto";
import type { Static } from "typebox";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FLEET_LIMIT } from "../../src/routes/fleet.js";
import type { FleetSchema } from "../../src/routes/robot-schemas.js";
import { usersHarness, type TestTenant, type UsersHarness } from "../users/harness.js";

type Fleet = Static<typeof FleetSchema>;

let h: UsersHarness;
let t: TestTenant;

beforeAll(async () => {
  h = await usersHarness();
});
afterAll(async () => {
  await h.close();
});
beforeEach(async () => {
  await h.reset();
  t = await h.tenant();
});

const MODEL = "(SELECT id FROM app.robot_models WHERE code = 'A2-W')";

/** A registered robot, written as the superuser (no certificate: the fleet read does not need one). */
async function robot(tenant: TestTenant, name: string, siteId: string | null): Promise<string> {
  const creator = await h.member(tenant, "tenant_admin");
  const r = await h.superuser.query<{ id: string }>(
    `INSERT INTO app.robots (tenant_id, site_id, name, model_id, hardware_serial, role, created_by,
       retired_at)
     VALUES ($1, $2, $3, ${MODEL}, $4, 'inspection', $5, CASE WHEN $2::uuid IS NULL THEN now() END)
     RETURNING id`,
    [tenant.tenantId, siteId, name, `SN-${randomUUID()}`, creator.personId],
  );
  return r.rows[0]?.id ?? "";
}

async function presence(robotId: string, siteId: string): Promise<void> {
  await h.superuser.query(
    `INSERT INTO app.robot_presence (tenant_id, robot_id, site_id, connected, online_until,
       connected_at, activity, battery_percent, charging, supported_commands, allowed_commands,
       error_id, error_since, error_reason, error_message, error_reset_required, mission_name,
       progress_reached, progress_total, progress_unit, state_changed_at)
     VALUES ($1, $2, $3, true, now() + interval '1 minute', now() - interval '1 hour', 'error', 55,
       false, '[{"verb":"reset","effect":"clears_error"}]', '{reset,stop_request}', 'e-1',
       now() - interval '1 minute', 'stop_request', 'stopped (synthetic)', true, 'Route A',
       2, 5, 'waypoint', now())`,
    [t.tenantId, robotId, siteId],
  );
}

async function stop(robotId: string, issuedBy: string, state = "expired"): Promise<string> {
  const id = randomUUID();
  await h.superuser.query(
    `INSERT INTO app.commands (tenant_id, id, robot_id, verb, payload, issued_at, ttl_ms,
       expires_at, state, requested_seq, request_hash, issued_by, correlation_id)
     VALUES ($1, $2, $3, 'stop_request', '\\x0a00'::bytea, now(), 30000,
       now() + interval '30 seconds', $5, 1, decode(md5(random()::text) || md5(random()::text), 'hex'), $4,
       'synthetic')`,
    [t.tenantId, id, robotId, issuedBy, state],
  );
  return id;
}

async function fleet(personId: string, query = "") {
  const res = await h.inject({
    method: "GET",
    url: `/v1/fleet${query}`,
    headers: await h.headers(t, personId),
  });
  return { status: res.statusCode, body: res.statusCode === 200 ? res.json<Fleet>() : undefined };
}

describe("GET /v1/fleet against PostgreSQL", () => {
  it("answers every site for an all-sites grant, and only the granted site for a site grant", async () => {
    const q1 = await robot(t, "Q-01", t.siteIds[0]);
    const q2 = await robot(t, "Q-02", t.siteIds[1]);
    const admin = await h.member(t, "tenant_admin");
    const all = await fleet(admin.personId);
    expect(all.status).toBe(200);
    expect(all.body?.sites.map((s) => s.id).sort()).toEqual([...t.siteIds].sort());
    expect(all.body?.robots.map((r) => r.id)).toEqual([q1, q2]);

    const viewer = await h.member(t, "viewer", { siteId: t.siteIds[1] });
    const one = await fleet(viewer.personId);
    expect(one.body?.sites.map((s) => s.id)).toEqual([t.siteIds[1]]);
    expect(one.body?.robots.map((r) => r.id)).toEqual([q2]);
  });

  it("refuses a member whose grants hold fleet.view nowhere", async () => {
    const none = await h.member(t, null);
    expect((await fleet(none.personId)).status).toBe(403);
  });

  it("narrows with siteId and robotId, and answers 404 outside the person's sites", async () => {
    const q1 = await robot(t, "Q-01", t.siteIds[0]);
    const q2 = await robot(t, "Q-02", t.siteIds[1]);
    const admin = await h.member(t, "tenant_admin");
    expect((await fleet(admin.personId, `?siteId=${t.siteIds[1]}`)).body?.robots).toHaveLength(1);
    expect((await fleet(admin.personId, `?robotId=${q1}`)).body?.robots.map((r) => r.id)).toEqual([
      q1,
    ]);
    const operator = await h.member(t, "operator", { siteId: t.siteIds[0] });
    expect((await fleet(operator.personId, `?siteId=${t.siteIds[1]}`)).status).toBe(404);
    expect((await fleet(operator.personId, `?robotId=${q2}`)).status).toBe(404);
  });

  it("leaves out retired robots and reads never-connected ones as not connected", async () => {
    await robot(t, "Q-retired", null);
    const fresh = await robot(t, "Q-new", t.siteIds[0]);
    const admin = await h.member(t, "tenant_admin");
    const { body } = await fleet(admin.personId);
    expect(body?.robots).toHaveLength(1);
    expect(body?.robots[0]).toMatchObject({
      id: fresh,
      connected: false,
      onlineUntil: null,
      activity: null,
      supportedCommands: null,
      allowedCommands: null,
      progress: null,
      latestStop: null,
    });
  });

  it("returns presence v2 and the latest stop with its issuer's name; no position", async () => {
    const q1 = await robot(t, "Q-01", t.siteIds[0]);
    await presence(q1, t.siteIds[0]);
    await h.superuser.query(
      `INSERT INTO app.telemetry_samples (tenant_id, robot_id, time, frame, x_m, y_m, heading_rad,
         map_version, confidence) VALUES ($1, $2, now(), 'map', 1, 2, 0, 1, 0.9)`,
      [t.tenantId, q1],
    );
    const operator = await h.member(t, "operator", { siteId: t.siteIds[0] });
    await h.platform.query("UPDATE app.persons SET display_name = $2 WHERE id = $1", [
      operator.personId,
      "Olga Operator (synthetic)",
    ]);
    await stop(q1, operator.personId, "expired");
    const latest = await stop(q1, operator.personId, "completed");
    const { body } = await fleet(operator.personId);
    const [r] = body?.robots ?? [];
    expect(r).toMatchObject({
      connected: true,
      activity: "error",
      batteryPercent: 55,
      charging: false,
      supportedCommands: [{ verb: "reset", effect: "clears_error" }],
      allowedCommands: ["reset", "stop_request"],
      errorId: "e-1",
      errorReason: "stop_request",
      errorResetRequired: true,
      missionName: "Route A",
      progress: { reached: 2, total: 5, unit: "waypoint" },
      latestStop: { commandId: latest, state: "completed", issuedBy: "Olga Operator (synthetic)" },
    });
    expect(r?.errorSince).not.toBeNull();
    expect(r?.stateChangedAt).not.toBeNull();
    // The fleet row never carries the error message or a position.
    expect(JSON.stringify(body)).not.toMatch(/stopped \(synthetic\)|"pose"|"x":/);
  });

  it("reads a stop sent by a former member with issuedBy null", async () => {
    const q1 = await robot(t, "Q-01", t.siteIds[0]);
    const leaver = await h.member(t, "operator", { siteId: t.siteIds[0] });
    await stop(q1, leaver.personId);
    await h.superuser.query("DELETE FROM app.role_grants WHERE person_id = $1", [leaver.personId]);
    await h.superuser.query("DELETE FROM app.memberships WHERE person_id = $1", [leaver.personId]);
    const admin = await h.member(t, "tenant_admin");
    const { body } = await fleet(admin.personId);
    expect(body?.robots[0]?.latestStop).toMatchObject({ state: "expired", issuedBy: null });
  });

  it("never returns another tenant's robots", async () => {
    const other = await h.tenant();
    await robot(other, "Q-other", other.siteIds[0]);
    const mine = await robot(t, "Q-mine", t.siteIds[0]);
    const admin = await h.member(t, "tenant_admin");
    expect((await fleet(admin.personId)).body?.robots.map((r) => r.id)).toEqual([mine]);
  });

  it(`returns at most ${FLEET_LIMIT} robots, ordered by name, and says it truncated`, async () => {
    const creator = await h.member(t, "tenant_admin");
    await h.superuser.query(
      `INSERT INTO app.robots (tenant_id, site_id, name, model_id, hardware_serial, role, created_by)
       SELECT $1, $2, 'R-' || lpad(i::text, 4, '0'), ${MODEL}, 'SN-bulk-' || i, 'inspection', $3
       FROM generate_series(1, $4::int) AS i`,
      [t.tenantId, t.siteIds[0], creator.personId, FLEET_LIMIT + 1],
    );
    const { body } = await fleet(creator.personId);
    expect(body?.robots).toHaveLength(FLEET_LIMIT);
    expect(body?.robots[0]?.name).toBe("R-0001");
    expect(body?.truncated).toBe(true);
  });
});
