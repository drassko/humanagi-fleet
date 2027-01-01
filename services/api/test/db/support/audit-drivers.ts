// The coverage test's drivers (F-05, Technical Plan §5): one per state-changing
// route. Each later item that adds a route adds its driver here; a route
// without one fails the coverage test. Writers outside routes need no driver:
// the commit check in db.tx covers them.
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { makeTestCsr } from "@humanagi/robot-identity/testing";
import type { FastifyInstance, InjectOptions } from "fastify";
import { decodeTables, legOf } from "../../../src/db/route-tables.js";
import type { Seeded } from "../fixtures/synthetic/tenants.js";

// Routes that need a session get one from `headers` (F-31 plan item 8): a
// session row written directly for a seeded person, so drivers need no Keycloak.
export interface DriverHarness {
  /** A server built with a real Db, logged in as humanagi_api. */
  app: FastifyInstance;
  /** A seeded tenant. */
  tenantId: string;
  /** The seeded tenants and persons: p1 is tenant A's tenant admin, p2 an operator. */
  seed: Seeded;
  /** Sends a request with the given X-Request-Id, which the test then looks up. */
  inject(options: InjectOptions, requestId: string): Promise<{ statusCode: number }>;
  /** Headers of a fresh tenant-A session for `personId`, with the second factor when `stepUp`. */
  headers(personId: string, stepUp?: boolean): Promise<Record<string, string>>;
  /** F-11: a fresh sensor kit assigned to tenant A (in its pool); returns the assignment ID. */
  seedKit(): Promise<string>;
  /** F-13 P5: a new site of tenant A with versions 1 and 2 of one Map; returns the site. */
  seedMapSite(): Promise<string>;
  /** F-15a: a new site whose current version (3) is published, and a robot at the site. */
  seedPublishedMapSite(): Promise<{ siteId: string; number: number; robotId: string }>;
  /** F-17a: a new site whose current version has a POI on node 2 and ready travel tables. */
  seedRoutableSite(): Promise<{ siteId: string; number: number; poiId: string }>;
  /**
   * F-18a: an A2-W robot at `siteId` ready to take a dispatch: online with the delivery
   * feature and the test signing key, a kit attached, and a registry listing the site's
   * Map's point cloud. Returns the robot.
   */
  seedDispatchableRobot(siteId: string): Promise<string>;
}

/** Sends one request and fails unless it answered `status`; returns its request ID. */
async function expectStatus(
  h: DriverHarness,
  options: InjectOptions & { method: string; url: string },
  status: number,
): Promise<{ requestId: string }> {
  const requestId = randomUUID();
  const res = await h.inject(options, requestId);
  if (res.statusCode !== status) {
    throw new Error(
      `${options.method} ${options.url} answered ${res.statusCode}, expected ${status}`,
    );
  }
  return { requestId };
}

/** Keyed "METHOD url"; each driver makes one successful request and returns its request ID. */
export const ROUTE_DRIVERS: Record<string, (h: DriverHarness) => Promise<{ requestId: string }>> = {
  // F-11 (item 23): attach a fresh kit from the pool to a fresh A2-W robot, and detach it.
  "PUT /v1/sites/:siteId/robots/:robotId/sensor-kit": async (h) => {
    const robotId = await newA2wRobot(h);
    const assignmentId = await h.seedKit();
    return expectStatus(
      h,
      {
        method: "PUT",
        url: `/v1/sites/${h.seed.A.siteIds[0]}/robots/${robotId}/sensor-kit`,
        headers: await h.headers(h.seed.persons.p1),
        payload: { assignmentId },
      },
      200,
    );
  },
  "DELETE /v1/sites/:siteId/robots/:robotId/sensor-kit": async (h) => {
    const robotId = await newA2wRobot(h);
    const assignmentId = await h.seedKit();
    const url = `/v1/sites/${h.seed.A.siteIds[0]}/robots/${robotId}/sensor-kit`;
    const headers = await h.headers(h.seed.persons.p1);
    await expectStatus(h, { method: "PUT", url, headers, payload: { assignmentId } }, 200);
    return expectStatus(h, { method: "DELETE", url, headers }, 204);
  },
  // F-31 sites (plan item 9).
  "POST /v1/sites": async (h) =>
    expectStatus(
      h,
      {
        method: "POST",
        url: "/v1/sites",
        headers: await h.headers(h.seed.persons.p1, true),
        payload: { name: `Driver site ${randomUUID()}`, timezone: "UTC" },
      },
      201,
    ),
  "PATCH /v1/sites/:siteId": async (h) =>
    expectStatus(
      h,
      {
        method: "PATCH",
        url: `/v1/sites/${h.seed.A.siteIds[1]}`,
        headers: await h.headers(h.seed.persons.p1, true),
        payload: { address: `Driver road ${randomUUID()}` },
      },
      200,
    ),
  // F-31 people and grants (plan item 11). p2 is tenant A's operator on site 1.
  "POST /v1/people/:personId/grants": async (h) =>
    expectStatus(
      h,
      {
        method: "POST",
        url: `/v1/people/${h.seed.persons.p2}/grants`,
        headers: await h.headers(h.seed.persons.p1, true),
        payload: { role: "viewer", siteId: h.seed.A.siteIds[1] },
      },
      201,
    ),
  "DELETE /v1/grants/:grantId": async (h) => {
    const headers = await h.headers(h.seed.persons.p1, true);
    const created = await h.app.inject({
      method: "POST",
      url: `/v1/people/${h.seed.persons.p2}/grants`,
      headers: { ...headers, "sec-fetch-site": "same-origin" },
      payload: { role: "analyst", siteId: null },
    });
    const { grantId } = created.json<{ grantId: string }>();
    return expectStatus(h, { method: "DELETE", url: `/v1/grants/${grantId}`, headers }, 204);
  },
  "POST /v1/people/:personId/suspend": async (h) =>
    expectStatus(
      h,
      {
        method: "POST",
        url: `/v1/people/${h.seed.persons.p2}/suspend`,
        headers: await h.headers(h.seed.persons.p1, true),
      },
      200,
    ),
  "POST /v1/people/:personId/reactivate": async (h) =>
    expectStatus(
      h,
      {
        method: "POST",
        url: `/v1/people/${h.seed.persons.p2}/reactivate`,
        headers: await h.headers(h.seed.persons.p1, true),
      },
      200,
    ),
  "POST /v1/sites/:siteId/people/:personId/grants": async (h) =>
    expectStatus(
      h,
      {
        method: "POST",
        url: `/v1/sites/${h.seed.A.siteIds[0]}/people/${h.seed.persons.p2}/grants`,
        headers: await h.headers(h.seed.persons.p1, true),
        payload: { role: "analyst" },
      },
      201,
    ),
  "DELETE /v1/sites/:siteId/grants/:grantId": async (h) => {
    const headers = await h.headers(h.seed.persons.p1, true);
    const created = await h.app.inject({
      method: "POST",
      url: `/v1/sites/${h.seed.A.siteIds[0]}/people/${h.seed.persons.p2}/grants`,
      headers: { ...headers, "sec-fetch-site": "same-origin" },
      payload: { role: "viewer" },
    });
    const { grantId } = created.json<{ grantId: string }>();
    return expectStatus(
      h,
      { method: "DELETE", url: `/v1/sites/${h.seed.A.siteIds[0]}/grants/${grantId}`, headers },
      204,
    );
  },
  // F-31 invitations (plan items 19 and 22), with the coverage server's scripted broker.
  "POST /v1/invitations": async (h) =>
    expectStatus(
      h,
      {
        method: "POST",
        url: "/v1/invitations",
        headers: await h.headers(h.seed.persons.p1, true),
        payload: {
          invitationId: randomUUID(),
          email: `driver-${randomUUID().slice(0, 8)}@example.test`,
          firstName: "Driver",
          lastName: "Invitee",
          grants: [{ role: "viewer", siteId: null }],
        },
      },
      201,
    ),
  "POST /v1/sites/:siteId/invitations": async (h) =>
    expectStatus(
      h,
      {
        method: "POST",
        url: `/v1/sites/${h.seed.A.siteIds[0]}/invitations`,
        headers: await h.headers(h.seed.persons.p1, true),
        payload: {
          invitationId: randomUUID(),
          email: `driver-${randomUUID().slice(0, 8)}@example.test`,
          firstName: "Driver",
          lastName: "Invitee",
          roles: ["viewer"],
        },
      },
      201,
    ),
  "POST /v1/invitations/:membershipId/reissue": async (h) => {
    const headers = await h.headers(h.seed.persons.p1, true);
    const invited = await h.app.inject({
      method: "POST",
      url: "/v1/invitations",
      headers: { ...headers, "sec-fetch-site": "same-origin" },
      payload: {
        invitationId: randomUUID(),
        email: `driver-${randomUUID().slice(0, 8)}@example.test`,
        firstName: "Driver",
        lastName: "Invitee",
        grants: [{ role: "viewer", siteId: null }],
      },
    });
    const { membershipId } = invited.json<{ membershipId: string }>();
    return expectStatus(
      h,
      {
        method: "POST",
        url: `/v1/invitations/${membershipId}/reissue`,
        headers,
        payload: { invitationId: randomUUID() },
      },
      200,
    );
  },
  "POST /v1/sites/:siteId/invitations/:membershipId/reissue": async (h) => {
    const headers = await h.headers(h.seed.persons.p1, true);
    const site = h.seed.A.siteIds[0];
    const invited = await h.app.inject({
      method: "POST",
      url: `/v1/sites/${site}/invitations`,
      headers: { ...headers, "sec-fetch-site": "same-origin" },
      payload: {
        invitationId: randomUUID(),
        email: `driver-${randomUUID().slice(0, 8)}@example.test`,
        firstName: "Driver",
        lastName: "Invitee",
        roles: ["viewer"],
      },
    });
    const { membershipId } = invited.json<{ membershipId: string }>();
    return expectStatus(
      h,
      {
        method: "POST",
        url: `/v1/sites/${site}/invitations/${membershipId}/reissue`,
        headers,
        payload: { invitationId: randomUUID() },
      },
      200,
    );
  },
  // F-31 remove (plan item 24): a fresh invitee, so later drivers keep their people.
  "DELETE /v1/people/:personId": async (h) => {
    const headers = await h.headers(h.seed.persons.p1, true);
    const address = `driver-${randomUUID().slice(0, 8)}@example.test`;
    await h.app.inject({
      method: "POST",
      url: "/v1/invitations",
      headers: { ...headers, "sec-fetch-site": "same-origin" },
      payload: {
        invitationId: randomUUID(),
        email: address,
        firstName: "Driver",
        lastName: "Removed",
        grants: [{ role: "viewer", siteId: null }],
      },
    });
    const people = await h.app.inject({ method: "GET", url: "/v1/people?limit=1000", headers });
    const personId =
      people
        .json<{ items: { personId: string; email: string | null }[] }>()
        .items.find((p) => p.email === address)?.personId ?? "";
    return expectStatus(h, { method: "DELETE", url: `/v1/people/${personId}`, headers }, 204);
  },
  "DELETE /v1/sites/:siteId": async (h) => {
    const headers = await h.headers(h.seed.persons.p1, true);
    const created = await h.app.inject({
      method: "POST",
      url: "/v1/sites",
      headers: { ...headers, "sec-fetch-site": "same-origin" },
      payload: { name: `Driver site ${randomUUID()}`, timezone: "UTC" },
    });
    const { id } = created.json<{ id: string }>();
    return expectStatus(h, { method: "DELETE", url: `/v1/sites/${id}`, headers }, 204);
  },
  // F-07 robots (plan item 27). The seeded robot of tenant A (site 1) has a
  // current certificate; the other drivers register their own robot.
  "POST /v1/sites/:siteId/robots": async (h) =>
    expectStatus(
      h,
      {
        method: "POST",
        url: `/v1/sites/${h.seed.A.siteIds[0]}/robots`,
        headers: await h.headers(h.seed.persons.p1, true),
        payload: await robotBody(h),
      },
      201,
    ),
  "PATCH /v1/sites/:siteId/robots/:robotId": async (h) =>
    expectStatus(
      h,
      {
        method: "PATCH",
        url: `/v1/sites/${h.seed.A.siteIds[0]}/robots/${h.seed.A.robotId}`,
        headers: await h.headers(h.seed.persons.p1, true),
        payload: { legacyName: `HGI-${randomUUID().slice(0, 8)}` },
      },
      200,
    ),
  "POST /v1/sites/:siteId/robots/:robotId/move": async (h) => {
    const robotId = await newRobot(h);
    return expectStatus(
      h,
      {
        method: "POST",
        url: `/v1/sites/${h.seed.A.siteIds[0]}/robots/${robotId}/move`,
        headers: await h.headers(h.seed.persons.p1, true),
        payload: { toSiteId: h.seed.A.siteIds[1] },
      },
      200,
    );
  },
  // F-08 commands (build phase 3): the operator p2 queues a stop request.
  "POST /v1/sites/:siteId/robots/:robotId/commands": async (h) =>
    expectStatus(
      h,
      {
        method: "POST",
        url: `/v1/sites/${h.seed.A.siteIds[0]}/robots/${h.seed.A.robotId}/commands`,
        headers: await h.headers(h.seed.persons.p1),
        payload: { commandId: randomUUID(), verb: "stop_request" },
      },
      202,
    ),
  "POST /v1/sites/:siteId/robots/:robotId/revoke": async (h) =>
    expectStatus(
      h,
      {
        method: "POST",
        url: `/v1/sites/${h.seed.A.siteIds[0]}/robots/${h.seed.A.robotId}/revoke`,
        headers: await h.headers(h.seed.persons.p1, true),
      },
      200,
    ),
  "POST /v1/sites/:siteId/robots/:robotId/retire": async (h) => {
    const robotId = await newRobot(h);
    return expectStatus(
      h,
      {
        method: "POST",
        url: `/v1/sites/${h.seed.A.siteIds[0]}/robots/${robotId}/retire`,
        headers: await h.headers(h.seed.persons.p1, true),
      },
      200,
    );
  },
  "POST /v1/sites/:siteId/robots/:robotId/enrollment-token": async (h) => {
    const robotId = await newRobot(h);
    return expectStatus(
      h,
      {
        method: "POST",
        url: `/v1/sites/${h.seed.A.siteIds[0]}/robots/${robotId}/enrollment-token`,
        headers: await h.headers(h.seed.persons.p1, true),
      },
      201,
    );
  },
  "DELETE /v1/sites/:siteId/robots/:robotId/enrollment-token": async (h) => {
    const robotId = await newRobot(h);
    await issueToken(h, robotId);
    return expectStatus(
      h,
      {
        method: "DELETE",
        url: `/v1/sites/${h.seed.A.siteIds[0]}/robots/${robotId}/enrollment-token`,
        headers: await h.headers(h.seed.persons.p1, true),
      },
      204,
    );
  },
  "POST /v1/robot-enrollment": async (h) => {
    const token = await issueToken(h, await newRobot(h));
    return expectStatus(
      h,
      {
        method: "POST",
        url: "/v1/robot-enrollment",
        payload: { token, csr: (await makeTestCsr()).csrPem },
      },
      200,
    );
  },
  // F-13 (plan P3): a map import of the real site C graph at site 1 (the
  // coverage server signs with a synthetic object store); the cancel records
  // a second import at site 2, so the two never meet in flight.
  "POST /v1/sites/:siteId/map-imports": async (h) =>
    expectStatus(
      h,
      {
        method: "POST",
        url: `/v1/sites/${h.seed.A.siteIds[0]}/map-imports`,
        headers: await h.headers(h.seed.persons.p1),
        payload: mapImportBody(),
      },
      201,
    ),
  "DELETE /v1/sites/:siteId/map-imports/:importId": async (h) => {
    const site = h.seed.A.siteIds[1];
    const headers = await h.headers(h.seed.persons.p1);
    const res = await h.app.inject({
      method: "POST",
      url: `/v1/sites/${site}/map-imports`,
      headers: { ...headers, "sec-fetch-site": "same-origin" },
      payload: mapImportBody(),
    });
    if (res.statusCode !== 201) throw new Error(`map import answered ${res.statusCode}`);
    const { importId } = res.json<{ importId: string }>();
    return expectStatus(
      h,
      { method: "DELETE", url: `/v1/sites/${site}/map-imports/${importId}`, headers },
      204,
    );
  },
  // P4: records an import at site 2 (freed by the cancel driver, which runs
  // first: routes run in registration order) and reports its upload.
  "POST /v1/sites/:siteId/map-imports/:importId/uploaded": async (h) => {
    const site = h.seed.A.siteIds[1];
    const headers = await h.headers(h.seed.persons.p1);
    const res = await h.app.inject({
      method: "POST",
      url: `/v1/sites/${site}/map-imports`,
      headers: { ...headers, "sec-fetch-site": "same-origin" },
      payload: mapImportBody(),
    });
    if (res.statusCode !== 201) throw new Error(`map import answered ${res.statusCode}`);
    const { importId } = res.json<{ importId: string }>();
    return expectStatus(
      h,
      { method: "POST", url: `/v1/sites/${site}/map-imports/${importId}/uploaded`, headers },
      200,
    );
  },
  // P5: each on a site of its own with two committed versions, away from the
  // imports the other map drivers leave in flight.
  "POST /v1/sites/:siteId/map-versions/:number/export/cloud": async (h) => {
    const site = await h.seedMapSite();
    return expectStatus(
      h,
      {
        method: "POST",
        url: `/v1/sites/${site}/map-versions/1/export/cloud`,
        headers: await h.headers(h.seed.persons.p1),
      },
      200,
    );
  },
  // F-15a (plan item 28): the map editor's audited routes.
  "POST /v1/sites/:siteId/maps/:mapId/draft": async (h) => {
    const site = await h.seedMapSite();
    const mapId = await currentMapOf(h, site);
    return expectStatus(
      h,
      {
        method: "POST",
        url: `/v1/sites/${site}/maps/${mapId}/draft`,
        headers: await h.headers(h.seed.persons.p1),
      },
      201,
    );
  },
  "POST /v1/sites/:siteId/maps/:mapId/draft/takeover": async (h) => {
    const { site, mapId, headers } = await openedDraft(h);
    return expectStatus(
      h,
      { method: "POST", url: `/v1/sites/${site}/maps/${mapId}/draft/takeover`, headers },
      200,
    );
  },
  "DELETE /v1/sites/:siteId/maps/:mapId/draft": async (h) => {
    const { site, mapId, headers, fencing } = await openedDraft(h);
    return expectStatus(
      h,
      {
        method: "DELETE",
        url: `/v1/sites/${site}/maps/${mapId}/draft`,
        headers,
        payload: { fencing },
      },
      200,
    );
  },
  "POST /v1/sites/:siteId/maps/:mapId/draft/publish": async (h) => {
    const { site, mapId, headers, fencing, revision } = await openedDraft(h);
    return expectStatus(
      h,
      {
        method: "POST",
        url: `/v1/sites/${site}/maps/${mapId}/draft/publish`,
        headers,
        payload: { fencing, revision, acknowledged: [] },
      },
      202,
    );
  },
  "POST /v1/sites/:siteId/map-versions/:number/handovers": async (h) => {
    const { siteId, number, robotId } = await h.seedPublishedMapSite();
    return expectStatus(
      h,
      {
        method: "POST",
        url: `/v1/sites/${siteId}/map-versions/${number}/handovers`,
        headers: await h.headers(h.seed.persons.p1),
        payload: { robotId },
      },
      200,
    );
  },
  // F-15a P4: rollback loads version 1 into the draft p1 holds (make-current answers 409, unaudited).
  "POST /v1/sites/:siteId/map-versions/:number/rollback": async (h) => {
    const { site, headers, fencing } = await openedDraft(h);
    return expectStatus(
      h,
      {
        method: "POST",
        url: `/v1/sites/${site}/map-versions/1/rollback`,
        headers,
        payload: { fencing },
      },
      200,
    );
  },
  // F-15a P5: robot reviews of a file the robot was given (stamped with its version).
  "POST /v1/sites/:siteId/robot-reviews": async (h) => {
    const { siteId, payload, headers } = await givenFile(h);
    return expectStatus(
      h,
      { method: "POST", url: `/v1/sites/${siteId}/robot-reviews`, headers, payload },
      201,
    );
  },
  "POST /v1/sites/:siteId/robot-reviews/:reviewId/accept": async (h) => {
    const { siteId, reviewId, headers } = await createdReview(h);
    return expectStatus(
      h,
      {
        method: "POST",
        url: `/v1/sites/${siteId}/robot-reviews/${reviewId}/accept`,
        headers,
        payload: { draftRevision: null, accept: [], choices: {} },
      },
      200,
    );
  },
  "POST /v1/sites/:siteId/robot-reviews/:reviewId/dismiss": async (h) => {
    const { siteId, reviewId, headers } = await createdReview(h);
    return expectStatus(
      h,
      { method: "POST", url: `/v1/sites/${siteId}/robot-reviews/${reviewId}/dismiss`, headers },
      200,
    );
  },
  // F-17a (plan item 11): the route endpoints, each on a routable site of its own.
  "POST /v1/sites/:siteId/routes": async (h) => {
    const { siteId } = await h.seedRoutableSite();
    return expectStatus(
      h,
      {
        method: "POST",
        url: `/v1/sites/${siteId}/routes`,
        headers: await h.headers(h.seed.persons.p1),
        payload: { name: "Driver route" },
      },
      201,
    );
  },
  "PATCH /v1/sites/:siteId/routes/:routeId": async (h) => {
    const { siteId, routeId, headers } = await newRoute(h);
    return expectStatus(
      h,
      {
        method: "PATCH",
        url: `/v1/sites/${siteId}/routes/${routeId}`,
        headers,
        payload: { name: "Driver route renamed" },
      },
      200,
    );
  },
  "DELETE /v1/sites/:siteId/routes/:routeId": async (h) => {
    const { siteId, routeId, headers } = await newRoute(h);
    return expectStatus(
      h,
      { method: "DELETE", url: `/v1/sites/${siteId}/routes/${routeId}`, headers },
      204,
    );
  },
  "POST /v1/sites/:siteId/routes/:routeId/draft": async (h) => {
    const { siteId, routeId, headers } = await newRoute(h);
    return expectStatus(
      h,
      { method: "POST", url: `/v1/sites/${siteId}/routes/${routeId}/draft`, headers },
      201,
    );
  },
  "POST /v1/sites/:siteId/routes/:routeId/draft/takeover": async (h) => {
    const { siteId, routeId, headers } = await openedRouteDraft(h);
    return expectStatus(
      h,
      { method: "POST", url: `/v1/sites/${siteId}/routes/${routeId}/draft/takeover`, headers },
      200,
    );
  },
  // On a route with a published version, so the discard resets the draft (a route with none
  // is deleted instead, under routes.route.deleted).
  "DELETE /v1/sites/:siteId/routes/:routeId/draft": async (h) => {
    const r = await publishedRoute(h);
    const reopened = await h.app.inject({
      method: "POST",
      url: `/v1/sites/${r.siteId}/routes/${r.routeId}/draft`,
      headers: { ...r.headers, "sec-fetch-site": "same-origin" },
    });
    const { fencing } = reopened.json<{ fencing: number }>();
    return expectStatus(
      h,
      {
        method: "DELETE",
        url: `/v1/sites/${r.siteId}/routes/${r.routeId}/draft`,
        headers: r.headers,
        payload: { fencing },
      },
      200,
    );
  },
  // F-18a: a route published for A2-W robots, dispatched to a ready robot.
  "POST /v1/sites/:siteId/routes/:routeId/versions/:number/dispatches": async (h) => {
    const r = await savedRouteDraft(h, "A2-W");
    const published = await h.app.inject({
      method: "POST",
      url: `/v1/sites/${r.siteId}/routes/${r.routeId}/draft/publish`,
      headers: { ...r.headers, "sec-fetch-site": "same-origin" },
      payload: { fencing: r.fencing },
    });
    if (published.statusCode !== 201)
      throw new Error(`the route publish answered ${published.statusCode}`);
    const robotId = await h.seedDispatchableRobot(r.siteId);
    return expectStatus(
      h,
      {
        method: "POST",
        url: `/v1/sites/${r.siteId}/routes/${r.routeId}/versions/1/dispatches`,
        headers: r.headers,
        payload: { robotId, requestId: randomUUID() },
      },
      202,
    );
  },
  "POST /v1/sites/:siteId/routes/:routeId/draft/publish": async (h) => {
    const { siteId, routeId, headers, fencing } = await savedRouteDraft(h);
    return expectStatus(
      h,
      {
        method: "POST",
        url: `/v1/sites/${siteId}/routes/${routeId}/draft/publish`,
        headers,
        payload: { fencing, note: "driver" },
      },
      201,
    );
  },
};

/** F-15a P5: a published site, a robot given its current version, and that file as a review body. */
async function givenFile(h: DriverHarness): Promise<{
  siteId: string;
  headers: Record<string, string>;
  payload: { robotId: string; graph: { fileName: string; fileBase64: string } };
}> {
  const { siteId, number, robotId } = await h.seedPublishedMapSite();
  const headers = await h.headers(h.seed.persons.p1);
  const res = await h.app.inject({
    method: "POST",
    url: `/v1/sites/${siteId}/map-versions/${number}/handovers`,
    headers: { ...headers, "sec-fetch-site": "same-origin" },
    payload: { robotId },
  });
  if (res.statusCode !== 200) throw new Error(`handover answered ${res.statusCode}`);
  return {
    siteId,
    headers,
    payload: {
      robotId,
      graph: { fileName: "robot.json", fileBase64: res.rawPayload.toString("base64") },
    },
  };
}

/** F-15a P5: a proposed review of a file the robot was given. */
async function createdReview(
  h: DriverHarness,
): Promise<{ siteId: string; reviewId: string; headers: Record<string, string> }> {
  const { siteId, headers, payload } = await givenFile(h);
  const res = await h.app.inject({
    method: "POST",
    url: `/v1/sites/${siteId}/robot-reviews`,
    headers: { ...headers, "sec-fetch-site": "same-origin" },
    payload,
  });
  if (res.statusCode !== 201) throw new Error(`review answered ${res.statusCode}: ${res.body}`);
  return { siteId, headers, reviewId: res.json<{ id: string }>().id };
}

/** F-15a: the site's current Map, read through the maps list. */
async function currentMapOf(h: DriverHarness, site: string): Promise<string> {
  const res = await h.app.inject({
    method: "GET",
    url: `/v1/sites/${site}/maps`,
    headers: { ...(await h.headers(h.seed.persons.p1)), "sec-fetch-site": "same-origin" },
  });
  return res.json<{ currentMapId: string }>().currentMapId;
}

/** F-15a: a fresh map site with its draft open and held by p1. */
async function openedDraft(h: DriverHarness): Promise<{
  site: string;
  mapId: string;
  headers: Record<string, string>;
  fencing: number;
  revision: number;
}> {
  const site = await h.seedMapSite();
  const mapId = await currentMapOf(h, site);
  const headers = await h.headers(h.seed.persons.p1);
  const res = await h.app.inject({
    method: "POST",
    url: `/v1/sites/${site}/maps/${mapId}/draft`,
    headers: { ...headers, "sec-fetch-site": "same-origin" },
  });
  const draft = res.json<{ fencing: number; revision: number }>();
  return { site, mapId, headers, fencing: draft.fencing, revision: draft.revision };
}

/** F-17a: a route on a routable site of its own, created by the tenant admin. */
async function newRoute(h: DriverHarness): Promise<{
  siteId: string;
  routeId: string;
  poiId: string;
  headers: Record<string, string>;
}> {
  const { siteId, poiId } = await h.seedRoutableSite();
  const headers = await h.headers(h.seed.persons.p1);
  const res = await h.app.inject({
    method: "POST",
    url: `/v1/sites/${siteId}/routes`,
    headers: { ...headers, "sec-fetch-site": "same-origin" },
    payload: { name: `Route ${randomUUID().slice(0, 8)}` },
  });
  return { siteId, routeId: res.json<{ id: string }>().id, poiId, headers };
}

/** F-17a: a new route whose draft the tenant admin holds. */
async function openedRouteDraft(h: DriverHarness): Promise<{
  siteId: string;
  routeId: string;
  poiId: string;
  headers: Record<string, string>;
  fencing: number;
  revision: number;
}> {
  const r = await newRoute(h);
  const res = await h.app.inject({
    method: "POST",
    url: `/v1/sites/${r.siteId}/routes/${r.routeId}/draft`,
    headers: { ...r.headers, "sec-fetch-site": "same-origin" },
  });
  const draft = res.json<{ fencing: number; revision: number }>();
  return { ...r, fencing: draft.fencing, revision: draft.revision };
}

/**
 * F-17a: an opened draft saved with one stop (the seed POI on node 2) between dock node 0
 * and back, with the legs the server will compute (the same tables, the same walk).
 */
async function savedRouteDraft(
  h: DriverHarness,
  robotModel = "GO2-W",
): Promise<{
  siteId: string;
  routeId: string;
  headers: Record<string, string>;
  fencing: number;
}> {
  const r = await openedRouteDraft(h);
  const t = decodeTables(TABLES_SITE_C);
  if (t === null) throw new Error("the site-C tables don't decode");
  const legs = [
    [0, 2],
    [2, 0],
  ].map(([a, b]) => {
    const leg = legOf(t, a as number, b as number);
    return {
      from: a,
      to: b,
      nodes: leg.nodes,
      anchors: leg.anchors,
      hops: leg.hops,
      lengthM: leg.lengthM,
      timeS: leg.timeS,
    };
  });
  const document = {
    robotModel,
    startNode: 0,
    endNode: 0,
    stops: [{ poiId: r.poiId }],
    plan: null,
    legs: { versionNumber: null, items: legs },
  };
  const saved = await h.app.inject({
    method: "PUT",
    url: `/v1/sites/${r.siteId}/routes/${r.routeId}/draft`,
    headers: { ...r.headers, "sec-fetch-site": "same-origin" },
    payload: { revision: r.revision, fencing: r.fencing, document },
  });
  if (saved.statusCode !== 200)
    throw new Error(`the route draft save answered ${saved.statusCode}`);
  return { siteId: r.siteId, routeId: r.routeId, headers: r.headers, fencing: r.fencing };
}

/** F-17a: a route published once (r1). */
async function publishedRoute(h: DriverHarness): Promise<{
  siteId: string;
  routeId: string;
  headers: Record<string, string>;
}> {
  const r = await savedRouteDraft(h);
  const res = await h.app.inject({
    method: "POST",
    url: `/v1/sites/${r.siteId}/routes/${r.routeId}/draft/publish`,
    headers: { ...r.headers, "sec-fetch-site": "same-origin" },
    payload: { fencing: r.fencing },
  });
  if (res.statusCode !== 201) throw new Error(`the route publish answered ${res.statusCode}`);
  return { siteId: r.siteId, routeId: r.routeId, headers: r.headers };
}

const TABLES_SITE_C = readFileSync(
  new URL("../../../../../packages/shared/fixtures/routes/tables-site-c.bin", import.meta.url),
);

/** A register body with a fresh name and serial. */
/** F-11: registers an A2-W robot at tenant A's first site (sensor kits fit the A2-W); returns its ID. */
async function newA2wRobot(h: DriverHarness): Promise<string> {
  const headers = {
    ...(await h.headers(h.seed.persons.p1, true)),
    "sec-fetch-site": "same-origin",
  };
  const models = await h.app.inject({ method: "GET", url: "/v1/robot-models", headers });
  const modelId =
    models.json<{ id: string; code: string }[]>().find((m) => m.code === "A2-W")?.id ?? "";
  const tag = randomUUID().slice(0, 8);
  const res = await h.app.inject({
    method: "POST",
    url: `/v1/sites/${h.seed.A.siteIds[0]}/robots`,
    headers,
    payload: {
      name: `Driver kit robot ${tag}`,
      modelId,
      hardwareSerial: `DRV-K-${tag}`,
      role: "inspection",
    },
  });
  return res.json<{ id: string }>().id;
}

async function robotBody(h: DriverHarness) {
  const models = await h.app.inject({
    method: "GET",
    url: "/v1/robot-models",
    headers: await h.headers(h.seed.persons.p1, true),
  });
  const modelId = models.json<{ id: string }[]>()[0]?.id ?? "";
  const tag = randomUUID().slice(0, 8);
  return { name: `Driver robot ${tag}`, modelId, hardwareSerial: `DRV-${tag}`, role: "inspection" };
}

/** Registers a robot at tenant A's first site; returns its ID. */
async function newRobot(h: DriverHarness): Promise<string> {
  const res = await h.app.inject({
    method: "POST",
    url: `/v1/sites/${h.seed.A.siteIds[0]}/robots`,
    headers: { ...(await h.headers(h.seed.persons.p1, true)), "sec-fetch-site": "same-origin" },
    payload: await robotBody(h),
  });
  return res.json<{ id: string }>().id;
}

/** Issues an enrollment token for a robot at tenant A's first site. */
async function issueToken(h: DriverHarness, robotId: string): Promise<string> {
  const res = await h.app.inject({
    method: "POST",
    url: `/v1/sites/${h.seed.A.siteIds[0]}/robots/${robotId}/enrollment-token`,
    headers: { ...(await h.headers(h.seed.persons.p1, true)), "sec-fetch-site": "same-origin" },
  });
  return res.json<{ token: string }>().token;
}

/** A map import's body: the real site C graph (CLAUDE.md §5.2) and a synthetic point cloud's metadata. */
function mapImportBody() {
  const graph = readFileSync(
    new URL("../../../../../packages/shared/fixtures/maps/site-c/graph.json", import.meta.url),
  );
  return {
    pcd: {
      fileName: "cloud.pcd",
      size: 1_666_840,
      sha256: randomBytes(32).toString("hex"),
      points: 138_882,
    },
    graph: { fileName: "graph.json", fileBase64: graph.toString("base64") },
  };
}
