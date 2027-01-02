// Synthetic test data (CLAUDE.md §5.2): tenants, sites, people and robots; not real data.
// The robot management and token routes against PostgreSQL (F-07, plan items
// 23–24): access by role and site, conflicts, moves, revoke and retire, the
// token, their audit rows and live events.
import { decodeEnrollmentToken, spkiPin } from "@humanagi/robot-identity";
import { makeTestCa, makeTestCsr, type TestCa } from "@humanagi/robot-identity/testing";
import { MemoryLiveBus, type LiveEvent } from "@humanagi/shared/live";
import { encodeLiveEvent } from "@humanagi/shared/live/schema";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PROBLEM_TYPES } from "../../src/plugins/problem.js";
import { robotSigner } from "../../src/robots/signer.js";
import { usersHarness, type TestTenant, type UsersHarness } from "../users/harness.js";

const HOST = "robots.test:443";
let h: UsersHarness;
let t: TestTenant;
let ca: TestCa;
let events: LiveEvent[];
const bus = new MemoryLiveBus(encodeLiveEvent);

beforeAll(async () => {
  ca = await makeTestCa();
  bus.subscribe(
    (e) => events.push(e),
    () => undefined,
  );
  h = await usersHarness({
    live: { bus },
    robots: {
      signer: robotSigner({
        intermediatePem: ca.intermediatePem,
        intermediateKeyPem: ca.signing.keyPem,
        rootPem: ca.rootPem,
      }),
      hostname: HOST,
    },
  });
});
afterAll(async () => {
  await h.close();
});
beforeEach(async () => {
  await h.reset();
  t = await h.tenant();
  events = [];
});

async function modelId(code = "A2-W"): Promise<string> {
  const r = await h.superuser.query<{ id: string }>(
    "SELECT id FROM app.robot_models WHERE code = $1",
    [code],
  );
  return r.rows[0]?.id ?? "";
}

async function admin() {
  const a = await h.member(t, "tenant_admin");
  return { ...a, headers: await h.headers(t, a.personId, true) };
}

async function register(
  headers: Record<string, string>,
  body: Record<string, unknown> = {},
  siteId = t.siteIds[0],
) {
  return h.inject({
    method: "POST",
    url: `/v1/sites/${siteId}/robots`,
    headers,
    payload: {
      name: "Q-07",
      modelId: await modelId(),
      hardwareSerial: "SN-1",
      role: "inspection",
      ...body,
    },
  });
}

async function enroll(token: string) {
  const csr = await makeTestCsr();
  return h.app.inject({
    method: "POST",
    url: "/v1/robot-enrollment",
    payload: { token, csr: csr.csrPem },
  });
}

describe("robot management", () => {
  it("publishes robot.certificate.changed only when the change commits", async () => {
    const a = await admin();
    const robot = (await register(a.headers)).json<{ id: string }>();
    const token = (
      await h.inject({
        method: "POST",
        url: `/v1/sites/${t.siteIds[0]}/robots/${robot.id}/enrollment-token`,
        headers: a.headers,
      })
    ).json<{ token: string }>().token;
    await enroll(token);
    events = [];
    // A deferred trigger fails the revoke at COMMIT, after the route has published.
    await h.superuser.query(`
      CREATE FUNCTION public.f07_fail_at_commit() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'failed at commit (test)'; END $$;
      CREATE CONSTRAINT TRIGGER f07_fail_at_commit AFTER UPDATE ON app.robots
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.f07_fail_at_commit();
    `);
    try {
      const failed = await h.inject({
        method: "POST",
        url: `/v1/sites/${t.siteIds[0]}/robots/${robot.id}/revoke`,
        headers: a.headers,
      });
      expect(failed.statusCode).toBe(500);
      expect(events).toEqual([]);
    } finally {
      await h.superuser.query(
        "DROP TRIGGER f07_fail_at_commit ON app.robots; DROP FUNCTION public.f07_fail_at_commit()",
      );
    }
    const revoked = await h.inject({
      method: "POST",
      url: `/v1/sites/${t.siteIds[0]}/robots/${robot.id}/revoke`,
      headers: a.headers,
    });
    expect(revoked.statusCode).toBe(200);
    expect(events).toEqual([
      expect.objectContaining({ type: "robot.certificate.changed", robotId: robot.id }),
    ]);
  });

  it("lists the model catalogue with specs to confirm", async () => {
    const a = await admin();
    const res = await h.inject({ method: "GET", url: "/v1/robot-models", headers: a.headers });
    expect(res.json<{ code: string; specsStatus: string; maxSpeedMps: null }[]>()).toEqual([
      expect.objectContaining({ code: "A2-W", specsStatus: "to_confirm", maxSpeedMps: null }),
      expect.objectContaining({ code: "G1", specsStatus: "to_confirm" }),
      expect.objectContaining({ code: "GO2-W", specsStatus: "to_confirm" }),
    ]);
  });

  it("a tenant admin registers a robot, audited; it lists as not enrolled", async () => {
    const a = await admin();
    const created = await register(a.headers, { legacyName: "HGI-A2W" });
    expect(created.statusCode).toBe(201);
    const robot = created.json<{ id: string; certificateState: string; model: { code: string } }>();
    expect(robot).toMatchObject({
      certificateState: "not_enrolled",
      legacyName: "HGI-A2W",
      model: { code: "A2-W" },
    });
    const list = await h.inject({
      method: "GET",
      url: `/v1/sites/${t.siteIds[0]}/robots`,
      headers: a.headers,
    });
    expect(list.json<{ items: { id: string }[] }>().items.map((r) => r.id)).toEqual([robot.id]);
    expect(await h.audits(t.tenantId, "robots.robot.registered")).toEqual([
      {
        stage: "done",
        details: { site_id: t.siteIds[0], model_id: await modelId(), role: "inspection" },
      },
    ]);
  });

  it("refuses a taken name or serial (case and spaces ignored), and an unknown model", async () => {
    const a = await admin();
    await register(a.headers);
    const name = await register(a.headers, { hardwareSerial: "SN-2" });
    expect(name.json()).toMatchObject({ type: PROBLEM_TYPES["robot-name-taken"].type });
    const serial = await register(a.headers, { name: "Q-08", hardwareSerial: " sn-1 " });
    expect(serial.json()).toMatchObject({ type: PROBLEM_TYPES["robot-serial-taken"].type });
    const model = await register(a.headers, {
      name: "Q-09",
      hardwareSerial: "SN-9",
      modelId: t.siteIds[0],
    });
    expect(model.statusCode).toBe(400);
  });

  it("renames a robot, audited; a taken name is robot-name-taken, and no conflict names a site", async () => {
    const a = await admin();
    const q07 = (await register(a.headers)).json<{ id: string }>();
    await register(a.headers, { name: "Q-08", hardwareSerial: "SN-8" }, t.siteIds[1]);
    const url = `/v1/sites/${t.siteIds[0]}/robots/${q07.id}`;

    const renamed = await h.inject({
      method: "PATCH",
      url,
      headers: a.headers,
      payload: { name: "Q-17", legacyName: "go2w-old-17" },
    });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json()).toMatchObject({ name: "Q-17", legacyName: "go2w-old-17" });
    expect(await h.audits(t.tenantId, "robots.robot.updated")).toHaveLength(1);

    // Q-08 sits at the other site (names are trimmed and ignore case): the answer says the name is taken, not where.
    const taken = await h.inject({
      method: "PATCH",
      url,
      headers: a.headers,
      payload: { name: " q-08 " },
    });
    expect(taken.statusCode).toBe(409);
    expect(taken.json()).toMatchObject({ type: PROBLEM_TYPES["robot-name-taken"].type });
    const blank = await h.inject({
      method: "PATCH",
      url,
      headers: a.headers,
      payload: { name: "   " },
    });
    expect(blank.statusCode).toBe(400);
    const spaced = await register(a.headers, {
      name: "  Q-18 ",
      hardwareSerial: "SN-18",
      legacyName: " go2w-18 ",
    });
    expect(spaced.json()).toMatchObject({ name: "Q-18", legacyName: "go2w-18" });
    const serial = await register(a.headers, { name: "Q-09", hardwareSerial: "SN-8" });
    expect(serial.json()).toMatchObject({ type: PROBLEM_TYPES["robot-serial-taken"].type });
    for (const body of [taken.body, serial.body]) {
      for (const siteId of t.siteIds) expect(body).not.toContain(siteId);
    }
  });

  it("limits a site manager to their own site, and hides robots from other roles", async () => {
    const a = await admin();
    const robot = (await register(a.headers)).json<{ id: string }>();
    const m2 = await h.member(t, "site_manager", { siteId: t.siteIds[1] });
    const h2 = await h.headers(t, m2.personId);
    // Naming their own site does not reach a robot of the other site.
    const via = await h.inject({
      method: "GET",
      url: `/v1/sites/${t.siteIds[1]}/robots/${robot.id}`,
      headers: h2,
    });
    expect(via.statusCode).toBe(404);
    const other = await h.inject({
      method: "GET",
      url: `/v1/sites/${t.siteIds[0]}/robots`,
      headers: h2,
    });
    expect(other.statusCode).toBe(403);
    for (const role of ["operator", "analyst", "viewer"] as const) {
      const p = await h.member(t, role);
      const res = await h.inject({
        method: "GET",
        url: `/v1/sites/${t.siteIds[0]}/robots`,
        headers: await h.headers(t, p.personId),
      });
      expect(res.statusCode, role).toBe(403);
    }
  });

  it("moves a robot between sites the person manages, audited with both sites", async () => {
    const a = await admin();
    const robot = (await register(a.headers)).json<{ id: string }>();
    const url = `/v1/sites/${t.siteIds[0]}/robots/${robot.id}/move`;
    const same = await h.inject({
      method: "POST",
      url,
      headers: a.headers,
      payload: { toSiteId: t.siteIds[0] },
    });
    expect(same.statusCode).toBe(400);
    const unknown = await h.inject({
      method: "POST",
      url,
      headers: a.headers,
      payload: { toSiteId: "5a1e0000-0000-4000-8000-0000000000ff" },
    });
    expect(unknown.statusCode).toBe(404);
    const m1 = await h.member(t, "site_manager", { siteId: t.siteIds[0] });
    const refused = await h.inject({
      method: "POST",
      url,
      headers: await h.headers(t, m1.personId),
      payload: { toSiteId: t.siteIds[1] },
    });
    expect(refused.statusCode).toBe(403);
    const moved = await h.inject({
      method: "POST",
      url,
      headers: a.headers,
      payload: { toSiteId: t.siteIds[1] },
    });
    expect(moved.statusCode).toBe(200);
    expect(await h.audits(t.tenantId, "robots.robot.moved")).toEqual([
      { stage: "done", details: { from_site_id: t.siteIds[0], to_site_id: t.siteIds[1] } },
    ]);
    // F-14a: robot.moved once for each site, so pages on either site re-read.
    await vi.waitFor(() =>
      expect(
        events.filter((e) => e.type === "robot.moved").map((e) => [e.robotId, e.siteId]),
      ).toEqual([
        [robot.id, t.siteIds[0]],
        [robot.id, t.siteIds[1]],
      ]),
    );
  });

  it("issues a token only to a tenant admin with a recent second factor; a new one cancels the old", async () => {
    const a = await admin();
    const robot = (await register(a.headers)).json<{ id: string }>();
    const url = `/v1/sites/${t.siteIds[0]}/robots/${robot.id}/enrollment-token`;
    const m1 = await h.member(t, "site_manager", { siteId: t.siteIds[0] });
    expect(
      (await h.inject({ method: "POST", url, headers: await h.headers(t, m1.personId, true) }))
        .statusCode,
    ).toBe(403);
    const noStepUp = await h.inject({
      method: "POST",
      url,
      headers: await h.headers(t, a.personId),
    });
    expect(noStepUp.json()).toMatchObject({ type: PROBLEM_TYPES["step-up-required"].type });

    const first = await h.inject({ method: "POST", url, headers: a.headers });
    expect(first.statusCode).toBe(201);
    const body = first.json<{ token: string; tokenId: string }>();
    const token = decodeEnrollmentToken(body.token);
    expect(token).toMatchObject({
      tenantId: t.tenantId,
      tokenId: body.tokenId,
      host: HOST,
      pin: spkiPin(ca.rootPem),
    });
    await h.inject({ method: "POST", url, headers: a.headers });
    const open = await h.superuser.query(
      "SELECT 1 FROM app.robot_enrollment_tokens WHERE robot_id = $1 AND used_at IS NULL AND cancelled_at IS NULL",
      [robot.id],
    );
    expect(open.rowCount).toBe(1);
    // The token never appears in the audit log, only its ID.
    const audits = await h.audits(t.tenantId, "robots.token.issued");
    expect(JSON.stringify(audits)).not.toContain(body.token);
    expect((await h.inject({ method: "DELETE", url, headers: a.headers })).statusCode).toBe(204);
    expect((await h.inject({ method: "DELETE", url, headers: a.headers })).statusCode).toBe(404);
  });

  it("enrolls, then a site manager revokes: the states and the event follow", async () => {
    const a = await admin();
    const robot = (await register(a.headers)).json<{ id: string }>();
    const tokenUrl = `/v1/sites/${t.siteIds[0]}/robots/${robot.id}/enrollment-token`;
    const token = (await h.inject({ method: "POST", url: tokenUrl, headers: a.headers })).json<{
      token: string;
    }>().token;
    const get = () =>
      h.inject({
        method: "GET",
        url: `/v1/sites/${t.siteIds[0]}/robots/${robot.id}`,
        headers: a.headers,
      });
    expect((await get()).json()).toMatchObject({ certificateState: "token_issued" });
    expect((await enroll(token)).statusCode).toBe(200);
    expect((await get()).json()).toMatchObject({ certificateState: "valid" });
    expect(events.map((e) => [e.type, e.robotId, e.siteId])).toEqual([
      ["robot.certificate.changed", robot.id, t.siteIds[0]],
    ]);

    const m1 = await h.member(t, "site_manager", { siteId: t.siteIds[0] });
    const revoked = await h.inject({
      method: "POST",
      url: `/v1/sites/${t.siteIds[0]}/robots/${robot.id}/revoke`,
      headers: await h.headers(t, m1.personId),
    });
    expect(revoked.json()).toMatchObject({ certificateState: "revoked", notAfter: null });
    expect(events).toHaveLength(2);
    expect(await h.audits(t.tenantId, "robots.certificate.revoked")).toHaveLength(1);
  });

  it("retires a robot: certificate ended, serial and name freed, 404 afterwards, the site deletable", async () => {
    const a = await admin();
    const robot = (await register(a.headers)).json<{ id: string }>();
    const token = (
      await h.inject({
        method: "POST",
        url: `/v1/sites/${t.siteIds[0]}/robots/${robot.id}/enrollment-token`,
        headers: a.headers,
      })
    ).json<{ token: string }>().token;
    await enroll(token);
    const retired = await h.inject({
      method: "POST",
      url: `/v1/sites/${t.siteIds[0]}/robots/${robot.id}/retire`,
      headers: a.headers,
    });
    expect(retired.json()).toMatchObject({ certificateState: "retired" });
    expect(
      (
        await h.inject({
          method: "GET",
          url: `/v1/sites/${t.siteIds[0]}/robots/${robot.id}`,
          headers: a.headers,
        })
      ).statusCode,
    ).toBe(404);
    // A retired robot is 404 on every robot and token route.
    const base = `/v1/sites/${t.siteIds[0]}/robots/${robot.id}`;
    for (const [method, url, payload] of [
      ["PATCH", base, { name: "Q-77" }],
      ["POST", `${base}/move`, { toSiteId: t.siteIds[1] }],
      ["POST", `${base}/revoke`, undefined],
      ["POST", `${base}/retire`, undefined],
      ["POST", `${base}/enrollment-token`, undefined],
      ["DELETE", `${base}/enrollment-token`, undefined],
    ] as const) {
      const res = await h.inject({
        method,
        url,
        headers: a.headers,
        ...(payload === undefined ? {} : { payload }),
      });
      expect([method, url, res.statusCode]).toEqual([method, url, 404]);
    }
    expect((await register(a.headers)).statusCode).toBe(201);
    const ended = await h.superuser.query<{ end_reason: string }>(
      "SELECT end_reason FROM app.robot_certificates WHERE robot_id = $1",
      [robot.id],
    );
    expect(ended.rows).toEqual([{ end_reason: "retired" }]);
    // The second site has only a retired robot's history: it can be deleted.
    const second = (
      await register(a.headers, { name: "Q-10", hardwareSerial: "SN-10" }, t.siteIds[1])
    ).json<{ id: string }>();
    await h.inject({
      method: "POST",
      url: `/v1/sites/${t.siteIds[1]}/robots/${second.id}/retire`,
      headers: a.headers,
    });
    expect(
      (await h.inject({ method: "DELETE", url: `/v1/sites/${t.siteIds[1]}`, headers: a.headers }))
        .statusCode,
    ).toBe(204);
    // An active robot blocks deletion.
    const blocked = await h.inject({
      method: "DELETE",
      url: `/v1/sites/${t.siteIds[0]}`,
      headers: a.headers,
    });
    expect(blocked.json()).toMatchObject({ type: PROBLEM_TYPES["site-in-use"].type });
  });
});

// F-08 §8: the state read, from presence and the latest telemetry sample.
describe("the state read", () => {
  it("reports a robot robot-link has never seen as offline, with no pose", async () => {
    const a = await admin();
    const robotId = (await register(a.headers)).json<{ id: string }>().id;
    const res = await h.inject({
      method: "GET",
      url: `/v1/sites/${t.siteIds[0]}/robots/${robotId}/state`,
      headers: a.headers,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      online: false,
      connected: false,
      link: { type: null },
      pose: null,
      // F-10: presence v2 is unknown (null), and there are no commands yet.
      supportedCommands: null,
      allowedCommands: null,
      progress: null,
      errorMessage: null,
      latestCommands: { stopRequest: null, endMission: null, reset: null },
    });
  });

  it("returns presence v2, the server time and the latest command per verb with its issuer (F-10 §3.2)", async () => {
    const a = await admin();
    await h.platform.query("UPDATE app.persons SET display_name = $2 WHERE id = $1", [
      a.personId,
      "Ada Admin (synthetic)",
    ]);
    const robotId = (await register(a.headers)).json<{ id: string }>().id;
    await h.superuser.query(
      `INSERT INTO app.robot_presence (tenant_id, robot_id, site_id, connected, online_until,
         connected_at, activity, error_id, error_since, error_reason, error_message,
         error_reset_required, supported_commands, allowed_commands, mission_name,
         progress_reached, progress_total, progress_unit, state_changed_at)
       VALUES ($1, $2, $3, true, now() + interval '1 minute', now(), 'error', 'e-9',
         '2026-12-18T09:00:00Z', 'stop_request', 'stopped (synthetic)', true,
         '[{"verb":"reset","effect":"clears_error"}]', '{reset,stop_request}', 'Route A', 1, 4,
         'waypoint', now())`,
      [t.tenantId, robotId, t.siteIds[0]],
    );
    const url = `/v1/sites/${t.siteIds[0]}/robots/${robotId}`;
    const sent = await h.inject({
      method: "POST",
      url: `${url}/commands`,
      headers: a.headers,
      payload: { commandId: "6f0b9a0c-0000-4000-8000-0000000000f1", verb: "stop_request" },
    });
    expect(sent.statusCode).toBe(202);
    const res = await h.inject({ method: "GET", url: `${url}/state`, headers: a.headers });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ serverTime: string }>();
    expect(Date.parse(body.serverTime)).not.toBeNaN();
    expect(body).toMatchObject({
      connected: true,
      activity: "error",
      errorId: "e-9",
      errorSince: "2026-12-18T09:00:00.000Z",
      errorReason: "stop_request",
      errorMessage: "stopped (synthetic)",
      errorResetRequired: true,
      supportedCommands: [{ verb: "reset", effect: "clears_error" }],
      allowedCommands: ["reset", "stop_request"],
      missionName: "Route A",
      progress: { reached: 1, total: 4, unit: "waypoint" },
      latestCommands: {
        stopRequest: {
          commandId: "6f0b9a0c-0000-4000-8000-0000000000f1",
          verb: "stop_request",
          state: "queued",
          issuedBy: "Ada Admin (synthetic)",
        },
        endMission: null,
        reset: null,
      },
    });
  });

  it("copies the named error's reason and time from presence into the reset's audit row (F-10 §6)", async () => {
    const a = await admin();
    const robotId = (await register(a.headers)).json<{ id: string }>().id;
    await h.superuser.query(
      `INSERT INTO app.robot_presence (tenant_id, robot_id, site_id, connected, error_id,
         error_since, error_reason)
       VALUES ($1, $2, $3, true, 'e-9', '2026-12-18T09:00:00Z', 'stop_request')`,
      [t.tenantId, robotId, t.siteIds[0]],
    );
    const reset = (commandId: string, revision: string) =>
      h.inject({
        method: "POST",
        url: `/v1/sites/${t.siteIds[0]}/robots/${robotId}/commands`,
        headers: a.headers,
        payload: { commandId, verb: "reset", revision, reset: { areaConfirmedSafe: true } },
      });
    expect((await reset("6f0b9a0c-0000-4000-8000-0000000000f2", "e-9")).statusCode).toBe(202);
    expect((await reset("6f0b9a0c-0000-4000-8000-0000000000f3", "e-other")).statusCode).toBe(202);
    const rows = (await h.audits(t.tenantId, "robots.command.issued")).filter(
      (r) => r.stage === "requested",
    );
    expect(rows.map((r) => r.details)).toEqual([
      {
        command_id: "6f0b9a0c-0000-4000-8000-0000000000f2",
        verb: "reset",
        ttl_ms: 10_000,
        error_reason: "stop_request",
        error_since: "2026-12-18T09:00:00.000Z",
      },
      { command_id: "6f0b9a0c-0000-4000-8000-0000000000f3", verb: "reset", ttl_ms: 10_000 },
    ]);
  });

  it("returns presence, the link and the latest telemetry sample's pose", async () => {
    const a = await admin();
    const robotId = (await register(a.headers)).json<{ id: string }>().id;
    await h.superuser.query(
      `INSERT INTO app.robot_presence (tenant_id, robot_id, site_id, connected, online_until,
         activity, battery_percent, link_type, signal_percent)
       VALUES ($1, $2, $3, true, now() + interval '1 minute', 'inspecting', 81, 'wifi', 80)`,
      [t.tenantId, robotId, t.siteIds[0]],
    );
    // Synthetic samples: the later one wins.
    for (const [time, x] of [
      ["2026-12-17T10:00:00Z", 1],
      ["2026-12-17T10:00:01Z", 2.5],
    ] as const) {
      await h.superuser.query(
        `INSERT INTO app.telemetry_samples (tenant_id, robot_id, site_id, time, frame, x_m, y_m,
           heading_rad, map_version, confidence)
         VALUES ($1, $2, $4, $3, 'map', $5, -2, 0.5, 3, 0.75)`,
        [t.tenantId, robotId, time, t.siteIds[0], x],
      );
    }
    const res = await h.inject({
      method: "GET",
      url: `/v1/sites/${t.siteIds[0]}/robots/${robotId}/state`,
      headers: a.headers,
    });
    expect(res.json()).toMatchObject({
      online: true,
      activity: "inspecting",
      batteryPercent: 81,
      link: { type: "wifi", signalPercent: 80 },
      pose: {
        at: "2026-12-17T10:00:01.000Z",
        frame: "map",
        x: 2.5,
        y: -2,
        heading: 0.5,
        mapVersion: 3,
        confidence: 0.75,
      },
    });
  });

  // F-14a CUJ 5: a robot moved S → T. Its samples recorded at S are never
  // shown at T, to a person limited to T; rows from before F-14a (no site) neither.
  it("returns only samples recorded at the site asked for (F-14a §3)", async () => {
    const a = await admin();
    const robotId = (await register(a.headers)).json<{ id: string }>().id;
    const sample = (siteId: string | null, time: string, x: number) =>
      h.superuser.query(
        `INSERT INTO app.telemetry_samples (tenant_id, robot_id, site_id, time, frame, x_m, y_m)
         VALUES ($1, $2, $3, $4, 'map', $5, 0)`,
        [t.tenantId, robotId, siteId, time, x],
      );
    await sample(t.siteIds[0], "2026-12-17T10:00:00Z", 1);
    await sample(null, "2026-12-17T10:00:05Z", 9);
    const moved = await h.inject({
      method: "POST",
      url: `/v1/sites/${t.siteIds[0]}/robots/${robotId}/move`,
      headers: a.headers,
      payload: { toSiteId: t.siteIds[1] },
    });
    expect(moved.statusCode).toBe(200);
    const atT = await h.member(t, "viewer", { siteId: t.siteIds[1] });
    const asT = await h.headers(t, atT.personId);
    const state = () =>
      h.inject({
        method: "GET",
        url: `/v1/sites/${t.siteIds[1]}/robots/${robotId}/state`,
        headers: asT,
      });
    expect((await state()).json()).toMatchObject({ pose: null });
    await sample(t.siteIds[1], "2026-12-17T09:00:00Z", 4);
    expect((await state()).json()).toMatchObject({
      pose: { at: "2026-12-17T09:00:00.000Z", x: 4 },
    });
  });
});
