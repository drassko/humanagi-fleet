/**
 * The map editor's routes (F-15a design Technical Plan §3, §8, §9, §14; plan
 * item 22). `maps.manage` at the site edits and publishes and reads the draft;
 * `fleet.view` reads published layers, publishes and handovers. A draft save,
 * a lease renewal and an id reservation write only the working copy: they are
 * in NO_AUDIT_ROUTES and run with DRAFT_EXEMPT. Rollback lands in P4 and
 * robot reviews in P5.
 */
import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  compareVersions,
  createHandover,
  currentMap,
  discardDraft,
  DRAFT_EXEMPT,
  draftFindings,
  getDraft,
  getPublish,
  latestHandovers,
  listHandovers,
  openDraft,
  renewLease,
  requestPublish,
  reserveIds,
  rollback,
  saveDraft,
  takeOver,
  versionLayers,
} from "../db/map-editor.js";
import { assertSite } from "../db/maps.js";
import { ProblemError } from "../plugins/problem.js";
import {
  ChangesSchema,
  CompareParams,
  DraftSchema,
  FencingBody,
  FindingsSchema,
  GraphFileSchema,
  HandoverBody,
  HandoverListQuery,
  HandoverListSchema,
  LatestHandoversSchema,
  LeaseSchema,
  MapParams,
  NotesSchema,
  PublishBody,
  PublishParams,
  PublishRequestedSchema,
  PublishSchema,
  ReservedSchema,
  ReserveIdsBody,
  RobotParams,
  SaveDraftBody,
  SavedSchema,
  TakenOverSchema,
  ZonesSchema,
} from "./map-editor-schemas.js";
import { VersionParams } from "./map-schemas.js";
import { SiteParams } from "./schemas.js";

const manage = { name: "maps.manage" as const, level: "site" as const, siteParam: "siteId" };
const view = { name: "fleet.view" as const, level: "site" as const, siteParam: "siteId" };

function personOf(request: FastifyRequest): string {
  const id = request.principal?.personId;
  if (id === undefined) throw new Error("map editor route without a person");
  return id;
}

function tenantOf(request: FastifyRequest): string {
  const id = request.principal?.tenantId;
  if (id === undefined || id === null) throw new Error("map editor route without a tenant");
  return id;
}

const encodeCursor = (h: { createdAt: string; id: string }) =>
  Buffer.from(`${h.createdAt}|${h.id}`, "utf8").toString("base64url");

function decodeCursor(cursor: string | undefined): { at: string; id: string } | null {
  if (cursor === undefined) return null;
  const [at, id] = Buffer.from(cursor, "base64url").toString("utf8").split("|");
  if (at === undefined || id === undefined || Number.isNaN(Date.parse(at))) {
    throw new ProblemError("validation", "The cursor isn't one this list gave.");
  }
  return { at, id };
}

export function mapEditorRoutes() {
  return (app: FastifyInstance) => {
    const r = app.withTypeProvider<TypeBoxTypeProvider>();
    const draftUrl = "/v1/sites/:siteId/maps/:mapId/draft";

    r.get(
      draftUrl,
      {
        config: { auth: { authority: "tenant", capability: manage }, audit: "none" },
        schema: {
          summary: "A map's draft and who holds it (F-15a)",
          security: [{ consoleSession: [] }],
          params: MapParams,
          response: { 200: DraftSchema },
        },
      },
      async (request) => {
        const { siteId, mapId } = request.params;
        const draft = await request.tenantTx((q) => getDraft(q, siteId, mapId));
        if (draft === null) throw new ProblemError("not-found", "The map has no draft.");
        return draft;
      },
    );

    r.post(
      draftUrl,
      {
        config: {
          auth: { authority: "tenant", capability: manage },
          audit: { action: "maps.draft.opened" },
        },
        schema: {
          summary:
            "Open a map's draft from its current version, and hold it if nobody does (F-15a)",
          security: [{ consoleSession: [] }],
          params: MapParams,
          response: { 200: DraftSchema, 201: DraftSchema },
        },
      },
      async (request, reply) => {
        const { siteId, mapId } = request.params;
        const personId = personOf(request);
        // Taking a free lease on an existing draft writes no audit row.
        const opened = await request.tenantTx(
          (q) => openDraft(q, siteId, mapId, personId),
          DRAFT_EXEMPT,
        );
        if (opened.created) {
          request.log.info(
            {
              event: "maps.draft.opened",
              tenant_id: tenantOf(request),
              site_id: siteId,
              map_id: mapId,
            },
            "map draft opened",
          );
        }
        return reply.code(opened.created ? 201 : 200).send(opened.draft);
      },
    );

    r.put(
      draftUrl,
      {
        config: { auth: { authority: "tenant", capability: manage }, audit: "none" },
        schema: {
          summary: "Save the whole draft document (revision and fencing number) (F-15a)",
          security: [{ consoleSession: [] }],
          params: MapParams,
          body: SaveDraftBody,
          response: { 200: SavedSchema },
        },
      },
      (request) => {
        const { siteId, mapId } = request.params;
        const personId = personOf(request);
        return request.tenantTx(
          (q) => saveDraft(q, siteId, mapId, personId, request.body),
          DRAFT_EXEMPT,
        );
      },
    );

    r.post(
      `${draftUrl}/lease`,
      {
        config: { auth: { authority: "tenant", capability: manage }, audit: "none" },
        schema: {
          summary: "Renew the hold on a draft (F-15a)",
          security: [{ consoleSession: [] }],
          params: MapParams,
          body: FencingBody,
          response: { 200: LeaseSchema },
        },
      },
      (request) => {
        const { mapId } = request.params;
        const personId = personOf(request);
        return request.tenantTx(
          (q) => renewLease(q, mapId, personId, request.body.fencing),
          DRAFT_EXEMPT,
        );
      },
    );

    r.post(
      `${draftUrl}/takeover`,
      {
        config: {
          auth: { authority: "tenant", capability: manage },
          audit: { action: "maps.draft.taken_over" },
        },
        schema: {
          summary:
            "Take a draft over: a free one, or (tenant admins) one someone else holds (F-15a)",
          security: [{ consoleSession: [] }],
          params: MapParams,
          response: { 200: TakenOverSchema },
        },
      },
      async (request) => {
        const { siteId, mapId } = request.params;
        const personId = personOf(request);
        const taken = await request.tenantTx((q, grants) =>
          takeOver(q, siteId, mapId, personId, grants),
        );
        request.log.info(
          {
            event: "maps.draft.taken_over",
            tenant_id: tenantOf(request),
            site_id: siteId,
            map_id: mapId,
          },
          "map draft taken over",
        );
        return taken;
      },
    );

    r.delete(
      draftUrl,
      {
        config: {
          auth: { authority: "tenant", capability: manage },
          audit: { action: "maps.draft.discarded" },
        },
        schema: {
          summary: "Discard the draft's changes: reset it to the current version (F-15a)",
          security: [{ consoleSession: [] }],
          params: MapParams,
          body: FencingBody,
          response: { 200: DraftSchema },
        },
      },
      (request) => {
        const { siteId, mapId } = request.params;
        const personId = personOf(request);
        return request.tenantTx((q) =>
          discardDraft(q, siteId, mapId, personId, request.body.fencing),
        );
      },
    );

    r.post(
      `${draftUrl}/ids`,
      {
        config: { auth: { authority: "tenant", capability: manage }, audit: "none" },
        schema: {
          summary: "Reserve new node ids for the draft from the map's counter (F-15a)",
          security: [{ consoleSession: [] }],
          params: MapParams,
          body: ReserveIdsBody,
          response: { 200: ReservedSchema },
        },
      },
      (request) => {
        const { mapId } = request.params;
        const personId = personOf(request);
        return request.tenantTx(
          (q) => reserveIds(q, mapId, personId, request.body.fencing, request.body.count),
          DRAFT_EXEMPT,
        );
      },
    );

    // P4 (plan item 31; design §11): load a version into the draft, with it as the base.
    r.post(
      "/v1/sites/:siteId/map-versions/:number/rollback",
      {
        config: {
          auth: { authority: "tenant", capability: manage },
          audit: { action: "maps.version.rolled_back" },
        },
        schema: {
          summary:
            "Load a version of the current map into its draft, to publish it again (F-15a; replaces make-current)",
          security: [{ consoleSession: [] }],
          params: VersionParams,
          body: FencingBody,
          response: { 200: DraftSchema },
        },
      },
      async (request) => {
        const { siteId, number } = request.params;
        const personId = personOf(request);
        // The draft is the site's current Map's (design §11).
        const draft = await request.tenantTx(async (q) =>
          rollback(
            q,
            siteId,
            (await currentMap(q, siteId)).mapId,
            personId,
            request.body.fencing,
            number,
          ),
        );
        request.log.info(
          {
            event: "maps.version.rolled_back",
            tenant_id: tenantOf(request),
            site_id: siteId,
            map_id: draft.mapId,
            version_number: number,
          },
          "map draft rolled back",
        );
        return draft;
      },
    );

    r.get(
      `${draftUrl}/findings`,
      {
        config: { auth: { authority: "tenant", capability: manage }, audit: "none" },
        schema: {
          summary: "The draft's validation report against its base version (F-15a)",
          security: [{ consoleSession: [] }],
          params: MapParams,
          response: { 200: FindingsSchema },
        },
      },
      (request) => {
        const { siteId, mapId } = request.params;
        return request.tenantTx((q) => draftFindings(q, siteId, mapId));
      },
    );

    r.post(
      `${draftUrl}/publish`,
      {
        config: {
          auth: { authority: "tenant", capability: manage },
          audit: { action: "maps.publish.requested" },
        },
        schema: {
          summary: "Publish the draft as the map's next version (F-15a)",
          security: [{ consoleSession: [] }],
          params: MapParams,
          body: PublishBody,
          response: { 202: PublishRequestedSchema },
        },
      },
      async (request, reply) => {
        const { siteId, mapId } = request.params;
        const personId = personOf(request);
        const result = await request.tenantTx((q) =>
          requestPublish(q, siteId, mapId, personId, request.body, request.id),
        );
        request.log.info(
          {
            event: "maps.publish.requested",
            tenant_id: tenantOf(request),
            site_id: siteId,
            map_id: mapId,
            publish_id: result.publishId,
          },
          "map publish requested",
        );
        return reply.code(202).send(result);
      },
    );

    r.get(
      "/v1/sites/:siteId/map-publishes/:publishId",
      {
        config: { auth: { authority: "tenant", capability: view }, audit: "none" },
        schema: {
          summary: "A map publish's state and outcome (F-15a)",
          security: [{ consoleSession: [] }],
          params: PublishParams,
          response: { 200: PublishSchema },
        },
      },
      (request) =>
        request.tenantTx((q) => getPublish(q, request.params.siteId, request.params.publishId)),
    );

    r.get(
      "/v1/sites/:siteId/map-versions/:number/compare/:other",
      {
        config: { auth: { authority: "tenant", capability: view }, audit: "none" },
        schema: {
          summary: "The changes from one map version to another (F-15a)",
          security: [{ consoleSession: [] }],
          params: CompareParams,
          response: { 200: ChangesSchema },
        },
      },
      async (request) => {
        const { siteId, number, other } = request.params;
        return {
          changes: await request.tenantTx((q) => compareVersions(q, siteId, number, other)),
        };
      },
    );

    r.get(
      "/v1/sites/:siteId/map-versions/:number/zones",
      {
        config: { auth: { authority: "tenant", capability: view }, audit: "none" },
        schema: {
          summary: "A map version's walls, no-go and speed zones (F-15a)",
          security: [{ consoleSession: [] }],
          params: VersionParams,
          response: { 200: ZonesSchema },
        },
      },
      async (request) => {
        const { siteId, number } = request.params;
        const layers = await request.tenantTx((q) => versionLayers(q, siteId, number));
        return { items: layers.zones };
      },
    );

    r.get(
      "/v1/sites/:siteId/map-versions/:number/notes",
      {
        config: { auth: { authority: "tenant", capability: view }, audit: "none" },
        schema: {
          summary: "A map version's notes (F-15a)",
          security: [{ consoleSession: [] }],
          params: VersionParams,
          response: { 200: NotesSchema },
        },
      },
      async (request) => {
        const { siteId, number } = request.params;
        const layers = await request.tenantTx((q) => versionLayers(q, siteId, number));
        return { items: layers.notes };
      },
    );

    r.post(
      "/v1/sites/:siteId/map-versions/:number/handovers",
      {
        config: {
          auth: { authority: "tenant", capability: manage },
          audit: { action: "maps.handover.exported" },
        },
        schema: {
          summary:
            "Give a robot the current published version, with its own node-id window (F-15a)",
          security: [{ consoleSession: [] }],
          params: VersionParams,
          body: HandoverBody,
          response: { 200: GraphFileSchema },
        },
      },
      async (request, reply) => {
        const { siteId, number } = request.params;
        const file = await request.tenantTx((q) =>
          createHandover(q, siteId, number, request.body.robotId),
        );
        request.log.info(
          {
            event: "maps.handover.exported",
            tenant_id: tenantOf(request),
            site_id: siteId,
            robot_id: request.body.robotId,
            handover_id: file.handoverId,
            version_number: number,
          },
          "map handed over to a robot",
        );
        return reply
          .type("application/json")
          .header("Content-Disposition", `attachment; filename="${file.fileName}"`)
          .send(Buffer.from(file.bytes));
      },
    );

    r.get(
      "/v1/sites/:siteId/robots/:robotId/handovers",
      {
        config: { auth: { authority: "tenant", capability: view }, audit: "none" },
        schema: {
          summary: "The map versions a robot was given at the site, newest first (F-15a)",
          security: [{ consoleSession: [] }],
          params: RobotParams,
          querystring: HandoverListQuery,
          response: { 200: HandoverListSchema },
        },
      },
      async (request) => {
        const { siteId, robotId } = request.params;
        const limit = request.query.limit ?? 50;
        const items = await request.tenantTx((q) =>
          listHandovers(q, siteId, robotId, limit + 1, decodeCursor(request.query.cursor)),
        );
        const page = items.slice(0, limit);
        const last = page.at(-1);
        return {
          items: page,
          nextCursor: items.length > limit && last ? encodeCursor(last) : null,
        };
      },
    );

    r.get(
      "/v1/sites/:siteId/handovers/latest",
      {
        config: { auth: { authority: "tenant", capability: view }, audit: "none" },
        schema: {
          summary: "Each robot's latest map version given at the site (F-15a)",
          security: [{ consoleSession: [] }],
          params: SiteParams,
          response: { 200: LatestHandoversSchema },
        },
      },
      async (request) => {
        const { siteId } = request.params;
        const items = await request.tenantTx(async (q) => {
          await assertSite(q, siteId);
          return latestHandovers(q, siteId);
        });
        return { items };
      },
    );
  };
}
