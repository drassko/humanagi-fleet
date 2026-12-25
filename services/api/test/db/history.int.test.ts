// Synthetic tenants, sites, robots, Maps and history rows (CLAUDE.md §5.2).
/**
 * The F-14b history reads against PostgreSQL (plan item 5), through the api:
 * stops, gaps, state spans, events and commands from the real queries; the
 * moment read; tenant isolation; robots never at the site; the site scope of
 * a robot that moved between sites; points placed on each Map across a
 * re-map.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { usersHarness, type TestTenant, type UsersHarness } from "../users/harness.js";
import {
  seedCommand,
  seedEvent,
  seedMap,
  seedSample,
  seedState,
} from "./fixtures/synthetic/history.js";

const MAP_1 = "4a000000-0000-4000-8000-0000000000a1";
const MAP_2 = "4a000000-0000-4000-8000-0000000000a2";

let h: UsersHarness;
let t: TestTenant;
let admin: { personId: string; headers: Record<string, string> };

/** The period: from two hours ago, one hour long, in whole seconds. */
const FROM = new Date(Math.floor(Date.now() / 1000) * 1000 - 2 * 3_600_000);
const TO = new Date(FROM.getTime() + 3_600_000);
const at = (s: number) => new Date(FROM.getTime() + s * 1000);

beforeAll(async () => {
  h = await usersHarness();
});
afterAll(async () => {
  await h.close();
});
beforeEach(async () => {
  await h.reset();
  t = await h.tenant();
  const a = await h.member(t, "tenant_admin");
  admin = { personId: a.personId, headers: await h.headers(t, a.personId) };
});

async function robot(tenant: TestTenant, siteId = tenant.siteIds[0]): Promise<string> {
  const id = randomUUID();
  const creator = await h.person("Robot creator");
  await h.superuser.query(
    `INSERT INTO app.robots (id, tenant_id, site_id, name, model_id, hardware_serial, role, created_by)
     VALUES ($1, $2, $3, $4, (SELECT id FROM app.robot_models WHERE code = 'A2-W'), $5, 'inspection', $6)`,
    [id, tenant.tenantId, siteId, `R-${id.slice(0, 6)}`, `SN-${id}`, creator.personId],
  );
  return id;
}

interface HistoryBody {
  bucketSeconds: number;
  maps: { mapId: string }[];
  eventTypes: string[];
  robots: {
    robotId: string;
    points: { t: number[] };
    placement: { first: number; last: number; map: number | null }[];
    stops: { from: number; to: number }[];
    gaps: { from: number; to: number; kind: string }[];
    states: { from: number; to: number; kind: string }[];
    events: { t: number[]; type: number[] };
    commands: { at: number; verb: string }[];
  }[];
}

/** `/history`, or with `path` "history/events" the second read (F14b-R4's fallback). */
function read(robots: string[], siteId = t.siteIds[0], headers = admin.headers, path = "history") {
  return h.inject({
    method: "GET",
    url: `/v1/sites/${siteId}/${path}?from=${FROM.toISOString()}&to=${TO.toISOString()}&robots=${robots.join(",")}`,
    headers,
  });
}

describe("the history read (F-14b §2)", () => {
  it("returns stops, gaps, state spans, events and commands from the stored rows", async () => {
    const site = t.siteIds[0];
    await seedMap(
      h.superuser,
      t.tenantId,
      site,
      MAP_1,
      1,
      new Date(FROM.getTime() - 86_400_000),
      admin.personId,
    );
    const r = await robot(t);
    // Walking for 2 minutes, standing at (5, 5) for 3 minutes, then nothing (a gap to the end).
    for (let s = 0; s <= 120; s += 1)
      await seedSample(h.superuser, t.tenantId, r, site, at(s), s / 10, 0);
    for (let s = 121; s <= 300; s += 1)
      await seedSample(h.superuser, t.tenantId, r, site, at(s), 5, 5);
    await seedState(h.superuser, t.tenantId, r, at(-60), { siteId: site, activity: "navigating" });
    await seedState(h.superuser, t.tenantId, r, at(150), { siteId: site, activity: "inspecting" });
    await seedEvent(h.superuser, t.tenantId, r, site, at(140), "capture_done", 3);
    await seedCommand(h.superuser, t.tenantId, r, admin.personId, at(200));

    const res = await read([r]);
    expect(res.statusCode).toBe(200);
    const body = res.json<HistoryBody>();
    expect(body.bucketSeconds).toBe(2);
    expect(body.maps.map((m) => m.mapId)).toEqual([MAP_1]);
    const got = body.robots[0];
    expect(got?.robotId).toBe(r);
    expect(got?.stops.some((s) => s.to - s.from >= 170)).toBe(true);
    expect(got?.gaps.some((g) => g.kind === "no_position" && g.to === 3600)).toBe(true);
    expect(got?.states.map((s) => s.kind)).toEqual(["state", "state"]);
    expect(got?.states[1]?.from).toBe(150);
    expect(got?.events.t).toEqual([]);
    const second = (await read([r], site, admin.headers, "history/events")).json<HistoryBody>();
    const ev = second.robots[0];
    expect(ev?.points.t).toEqual([]);
    expect(second.eventTypes[ev?.events.type[0] ?? -1]).toBe("capture_done");
    expect(ev?.commands).toEqual([expect.objectContaining({ at: 200, verb: "pause" })]);
  });

  it("scopes a robot that moved from another site to this one", async () => {
    const [siteA, siteB] = t.siteIds;
    await seedMap(
      h.superuser,
      t.tenantId,
      siteA,
      MAP_1,
      1,
      new Date(FROM.getTime() - 86_400_000),
      admin.personId,
    );
    const r = await robot(t, siteA);
    // At site B until 1,800 s, then at site A.
    await seedState(h.superuser, t.tenantId, r, at(-60), { siteId: siteB });
    await seedState(h.superuser, t.tenantId, r, at(1800), { siteId: siteA });
    await seedEvent(h.superuser, t.tenantId, r, siteB, at(600), "error_raised", 1);
    await seedEvent(h.superuser, t.tenantId, r, siteA, at(2000), "waypoint_reached", 2);
    await seedCommand(h.superuser, t.tenantId, r, admin.personId, at(700), "pause");
    await seedCommand(h.superuser, t.tenantId, r, admin.personId, at(2100), "resume");
    for (let s = 1800; s <= 1900; s += 1)
      await seedSample(h.superuser, t.tenantId, r, siteA, at(s), 1, 1);

    const body = (await read([r], siteA)).json<HistoryBody>();
    const got = body.robots[0];
    expect(got?.states.map((s) => [s.kind, s.from, s.to])).toEqual([
      ["other_site", 0, 1800],
      ["state", 1800, 3600],
    ]);
    const second = (await read([r], siteA, admin.headers, "history/events")).json<HistoryBody>();
    const ev = second.robots[0];
    expect(ev?.events.t).toEqual([2000]);
    expect(second.eventTypes).toEqual(["waypoint_reached"]);
    expect(ev?.commands.map((c) => c.verb)).toEqual(["resume"]);
  });

  it("tags points with each Map across a re-map", async () => {
    const site = t.siteIds[0];
    await seedMap(
      h.superuser,
      t.tenantId,
      site,
      MAP_1,
      1,
      new Date(FROM.getTime() - 86_400_000),
      admin.personId,
    );
    await seedMap(h.superuser, t.tenantId, site, MAP_2, 2, at(1800), admin.personId);
    const r = await robot(t);
    for (const s of [100, 110, 1900, 1910])
      await seedSample(h.superuser, t.tenantId, r, site, at(s), 1, 1);
    const body = (await read([r])).json<HistoryBody>();
    const placement = body.robots[0]?.placement ?? [];
    const mapsOf = placement.map((p) => (p.map === null ? null : body.maps[p.map]?.mapId));
    expect(mapsOf).toEqual([MAP_1, MAP_2]);
  });

  it("omits a robot never at the site, and answers another tenant's site as not found", async () => {
    const [siteA, siteB] = t.siteIds;
    await seedMap(
      h.superuser,
      t.tenantId,
      siteA,
      MAP_1,
      1,
      new Date(FROM.getTime() - 86_400_000),
      admin.personId,
    );
    const elsewhere = await robot(t, siteB);
    const body = (await read([elsewhere], siteA)).json<HistoryBody>();
    expect(body.robots).toEqual([]);
    const other = await h.tenant();
    expect((await read([elsewhere], other.siteIds[0])).statusCode).toBe(404);
  });
});

describe("the moment read (F-14b §3)", () => {
  it("returns each robot's last sample at or before the moment, with its age", async () => {
    const site = t.siteIds[0];
    await seedMap(
      h.superuser,
      t.tenantId,
      site,
      MAP_1,
      1,
      new Date(FROM.getTime() - 86_400_000),
      admin.personId,
    );
    const r = await robot(t);
    await seedSample(h.superuser, t.tenantId, r, site, at(90), 3, 4);
    await seedSample(h.superuser, t.tenantId, r, site, at(200), 9, 9);
    const res = await h.inject({
      method: "GET",
      url: `/v1/sites/${site}/history/at?t=${at(100).toISOString()}&robots=${r}`,
      headers: admin.headers,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      robots: [
        {
          robotId: r,
          at: at(90).toISOString(),
          ageSeconds: 10,
          x: 3,
          y: 4,
          mapId: MAP_1,
          basis: "assumed",
        },
      ],
    });
  });
});
