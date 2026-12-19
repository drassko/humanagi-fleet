// Synthetic test data (CLAUDE.md §5.2): tenants, sites, people, robots, serials and kit labels; not real data.
// The sensor kit routes against PostgreSQL (F-11, item 23): access by role and
// site, each problem, the idempotent attach, retirement, withdrawal, audit rows
// and live events.
import { MemoryLiveBus, type LiveEvent } from "@humanagi/shared/live";
import { encodeLiveEvent } from "@humanagi/shared/live/schema";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PROBLEM_TYPES } from "../../src/plugins/problem.js";
import { sensorKitProblem } from "../../src/routes/sensor-kits.js";
import { assignKit, ensureLaunchCatalogue, seedKit, withdrawKit } from "../db/support/sensors.js";
import { usersHarness, type Role, type TestTenant, type UsersHarness } from "../users/harness.js";

let h: UsersHarness;
let t: TestTenant;
let events: LiveEvent[];
const bus = new MemoryLiveBus(encodeLiveEvent);

beforeAll(async () => {
  bus.subscribe(
    (e) => events.push(e),
    () => undefined,
  );
  h = await usersHarness({ live: { bus } });
});
afterAll(async () => {
  await h.close();
});
beforeEach(async () => {
  await h.reset();
  await ensureLaunchCatalogue(h.superuser);
  t = await h.tenant();
  events = [];
});

async function robot(model: "A2-W" | "GO2-W" = "A2-W", siteId = t.siteIds[0]): Promise<string> {
  const creator = (await h.person()).personId;
  const rows = await h.superuser.query<{ id: string }>(
    `INSERT INTO app.robots (tenant_id, site_id, name, model_id, hardware_serial, role, created_by)
     VALUES ($1, $2, $3, (SELECT id FROM app.robot_models WHERE code = $4), $5, 'inspection', $6)
     RETURNING id`,
    [
      t.tenantId,
      siteId,
      `Q-${Math.random().toString(36).slice(2, 8)}`,
      model,
      `SN-${Math.random()}`,
      creator,
    ],
  );
  return rows.rows[0]?.id ?? "";
}

async function as(role: Role, siteId: string | null = t.siteIds[0]) {
  const m = await h.member(t, role, { siteId });
  return h.headers(t, m.personId, role === "tenant_admin");
}

const kitUrl = (robotId: string, siteId = t.siteIds[0]) =>
  `/v1/sites/${siteId}/robots/${robotId}/sensor-kit`;

async function pooled(): Promise<string> {
  return assignKit(h.platform, await seedKit(h.superuser), t.tenantId);
}

const attach = (
  headers: Record<string, string>,
  robotId: string,
  assignmentId: string,
  siteId = t.siteIds[0],
) => h.inject({ method: "PUT", url: kitUrl(robotId, siteId), headers, payload: { assignmentId } });

describe("sensor kit routes", () => {
  it("lets a tenant admin attach on any site, and returns the kit's view", async () => {
    const admin = await as("tenant_admin", null);
    const onSecond = await robot("A2-W", t.siteIds[1]);
    const res = await attach(admin, onSecond, await pooled(), t.siteIds[1]);
    expect(res.statusCode).toBe(200);
    const view = res.json<{
      platformType: { id: string; model: string };
      slots: {
        slot: string;
        model: string | null;
        sensorUnitId: string | null;
        mountUnconfirmed: boolean;
      }[];
    }>();
    expect(view.platformType).toMatchObject({
      id: "humanagi.a2w-inspection-kit",
      model: "A2-W inspection kit",
    });
    expect(view.slots.map((s) => s.slot)).toEqual(["thermal", "acoustic", "ultrasonic", "visual"]);
    expect(view.slots[0]).toMatchObject({ model: "PI 400", mountUnconfirmed: true });
    expect(view.slots[1]?.sensorUnitId).toBeNull();
    const del = await h.inject({
      method: "DELETE",
      url: kitUrl(onSecond, t.siteIds[1]),
      headers: admin,
    });
    expect(del.statusCode).toBe(204);
  });

  it("lets a site manager attach and detach on their own site only (CUJ 6)", async () => {
    const manager = await as("site_manager", t.siteIds[0]);
    const mine = await robot();
    const assignment = await pooled();
    expect((await attach(manager, mine, assignment)).statusCode).toBe(200);
    expect(
      (await h.inject({ method: "DELETE", url: kitUrl(mine), headers: manager })).statusCode,
    ).toBe(204);
    const other = await robot("A2-W", t.siteIds[1]);
    expect((await attach(manager, other, assignment, t.siteIds[1])).statusCode).toBe(403);
  });

  it("lets read-only roles read the kit but not the pool, attach or detach (CUJ 3b)", async () => {
    const admin = await as("tenant_admin", null);
    const q07 = await robot();
    await attach(admin, q07, await pooled());
    for (const role of ["operator", "analyst", "viewer"] as const) {
      const headers = await as(role);
      expect((await h.inject({ method: "GET", url: kitUrl(q07), headers })).statusCode, role).toBe(
        200,
      );
      expect(
        (
          await h.inject({
            method: "GET",
            url: `/v1/sites/${t.siteIds[0]}/sensor-kits/pool`,
            headers,
          })
        ).statusCode,
        role,
      ).toBe(403);
      expect((await attach(headers, q07, await pooled())).statusCode, role).toBe(403);
      expect(
        (await h.inject({ method: "DELETE", url: kitUrl(q07), headers })).statusCode,
        role,
      ).toBe(403);
    }
  });

  it("answers each problem type", async () => {
    const admin = await as("tenant_admin", null);
    const q07 = await robot();
    const assignment = await pooled();
    const typeOf = async (res: Promise<{ json: <T>() => T }>) =>
      (await res).json<{ type: string }>().type;

    expect(await typeOf(attach(admin, q07, assignment, t.siteIds[1]))).toBe(
      PROBLEM_TYPES["not-found"].type,
    );
    expect(await typeOf(attach(admin, q07, "00000000-0000-4000-8000-000000000000"))).toBe(
      PROBLEM_TYPES["assignment-not-current"].type,
    );
    const go2w = await robot("GO2-W");
    expect(await typeOf(attach(admin, go2w, assignment))).toBe(
      PROBLEM_TYPES["kit-model-mismatch"].type,
    );
    expect(await typeOf(h.inject({ method: "DELETE", url: kitUrl(q07), headers: admin }))).toBe(
      PROBLEM_TYPES["not-attached"].type,
    );
    await attach(admin, q07, assignment);
    expect(await typeOf(attach(admin, await robot(), assignment))).toBe(
      PROBLEM_TYPES["already-attached"].type,
    );
    expect(await typeOf(attach(admin, q07, await pooled()))).toBe(
      PROBLEM_TYPES["robot-has-kit"].type,
    );
  });

  it("maps a concurrent attach's unique violation to its problem", () => {
    const unique = (constraint: string) => ({ code: "23505", constraint });
    expect(sensorKitProblem(unique("sensor_attachments_one_per_assignment"))).toBe(
      "already-attached",
    );
    expect(sensorKitProblem(unique("sensor_attachments_one_per_robot"))).toBe("robot-has-kit");
    expect(sensorKitProblem(unique("other"))).toBeNull();
  });

  it("answers a repeated attach with 200, no audit entry and no event", async () => {
    const admin = await as("tenant_admin", null);
    const q07 = await robot();
    const assignment = await pooled();
    await attach(admin, q07, assignment);
    events = [];
    const again = await attach(admin, q07, assignment);
    expect(again.statusCode).toBe(200);
    expect(await h.audits(t.tenantId, "sensors.platform_unit.attached")).toHaveLength(1);
    expect(events).toEqual([]);
  });

  it("publishes one robot.sensors.changed per attach and per detach", async () => {
    const admin = await as("tenant_admin", null);
    const q07 = await robot();
    await attach(admin, q07, await pooled());
    await h.inject({ method: "DELETE", url: kitUrl(q07), headers: admin });
    const changed = events.filter((e) => e.type === "robot.sensors.changed");
    expect(changed.map((e) => [e.robotId, e.siteId])).toEqual([
      [q07, t.siteIds[0]],
      [q07, t.siteIds[0]],
    ]);
    const detached = await h.audits(t.tenantId, "sensors.platform_unit.detached");
    expect(detached.map((a) => (a.details as { reason: string }).reason)).toEqual(["detached"]);
  });

  it("lists the pool, paged by label", async () => {
    const admin = await as("tenant_admin", null);
    await pooled();
    await pooled();
    const first = await h.inject({
      method: "GET",
      url: `/v1/sites/${t.siteIds[0]}/sensor-kits/pool?limit=1`,
      headers: admin,
    });
    const page = first.json<{ items: { robotModels: string[] }[]; nextCursor: string | null }>();
    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.robotModels).toEqual(["A2-W"]);
    expect(page.nextCursor).not.toBeNull();
  });
});

describe("retiring a robot (CUJ 7)", () => {
  it("detaches its kit and publishes robot.sensors.changed", async () => {
    const admin = await as("tenant_admin", null);
    const q07 = await robot();
    const assignment = await pooled();
    await attach(admin, q07, assignment);
    events = [];
    const retired = await h.inject({
      method: "POST",
      url: `/v1/sites/${t.siteIds[0]}/robots/${q07}/retire`,
      headers: admin,
    });
    expect(retired.statusCode).toBe(200);
    expect(events.filter((e) => e.type === "robot.sensors.changed")).toHaveLength(1);
    const pool = await h.inject({
      method: "GET",
      url: `/v1/sites/${t.siteIds[0]}/sensor-kits/pool`,
      headers: admin,
    });
    expect(
      pool.json<{ items: { assignmentId: string }[] }>().items.map((i) => i.assignmentId),
    ).toContain(assignment);
    // A retired robot is at no site, so every sensor-kit route answers not-found.
    const typeOf = async (res: Promise<{ json: <T>() => T }>) =>
      (await res).json<{ type: string }>().type;
    expect(await typeOf(attach(admin, q07, assignment))).toBe(PROBLEM_TYPES["not-found"].type);
    const read = await h.inject({
      method: "GET",
      url: `/v1/sites/${t.siteIds[0]}/robots/${q07}/sensor-kit`,
      headers: admin,
    });
    expect(read.json<{ type: string }>().type).toBe(PROBLEM_TYPES["not-found"].type);
  });
});

describe("withdrawal (CUJ 4)", () => {
  it("ends the attachment; the tenant keeps its history and the robot shows no kit", async () => {
    const admin = await as("tenant_admin", null);
    const q07 = await robot();
    const kit = await seedKit(h.superuser);
    const assignment = await assignKit(h.platform, kit, t.tenantId);
    await attach(admin, q07, assignment);
    expect(await withdrawKit(h.platform, kit, t.tenantId)).toEqual({
      assignmentId: assignment,
      endedAttachment: true,
    });
    const view = await h.inject({ method: "GET", url: kitUrl(q07), headers: admin });
    expect(view.json()).toBeNull();
    const history = await h.superuser.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM app.sensor_attachments WHERE tenant_id = $1 AND detach_reason = 'platform_withdrawn'",
      [t.tenantId],
    );
    expect(history.rows[0]?.n).toBe("1");
  });
});
