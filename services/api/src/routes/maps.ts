/**
 * Map imports, maps, versions and the graph export (F-13 design §2, §3, §9,
 * §10; plan P3). `maps.manage` (tenant admins and site managers at their
 * sites) imports; `fleet.view` reads. No map route needs a second factor:
 * these are site actions, not tenant administration. `api` checks the graph
 * and the site, records the import and signs one upload link; it never
 * connects to object storage. `…/uploaded` queues the worker's map.import job
 * (P4); make-current and the cloud export are P5's.
 */
import { createHash, randomUUID } from "node:crypto";
import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import { checkPoseGraph, type GraphHeader, type Refusal } from "@humanagi/shared/maps";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Static } from "typebox";
import {
  assertSite,
  cancelImport,
  currentBase,
  currentVersionId,
  editorChecks,
  type EditorCheckReason,
  exportCloud,
  importInProgress,
  importState,
  listMaps,
  sitePeriods,
  markUploaded,
  recordImport,
  siteChecks,
  versionDetail,
  versionGraph,
  versionGraphFile,
  type SiteCheckReason,
} from "../db/maps.js";
import { ProblemError, type ProblemReason } from "../plugins/problem.js";
import { pgCode } from "../robots/store.js";
import type { FileSigner } from "../storage/sign.js";
import type { LiveBus } from "@humanagi/shared/live";
import {
  CreatedImportSchema,
  CreateMapImportBody,
  DownloadLinkSchema,
  GraphSchema,
  ImportParams,
  ImportSchema,
  MadeCurrentSchema,
  MAP_IMPORT_BODY_LIMIT,
  MapListSchema,
  UploadedSchema,
  VersionOrigin,
  VersionParams,
  VersionSchema,
  type GraphHeaderSchema,
} from "./map-schemas.js";
import { NoContent, SiteParams } from "./schemas.js";

export interface MapRouteOptions {
  /** Signs the upload and download links; without one, routes that need a link answer 503. */
  signer?: FileSigner | undefined;
  /** The largest point cloud a signed upload accepts, in bytes (MAP_MAX_PCD_BYTES). */
  maxPcdBytes: number;
  /** F-14a: publishes site.maps.changed (ADR-0011 F-14a amendment); unused since make-current's 409 (F-15a). */
  bus: LiveBus;
  now?: () => Date;
}

const manage = { name: "maps.manage" as const, level: "site" as const, siteParam: "siteId" };
const view = { name: "fleet.view" as const, level: "site" as const, siteParam: "siteId" };

/** The sentences of §3's site refusals; `import_in_progress` and `already_current` have their own problem types. */
const SITE_REASON_DETAIL: Record<
  Exclude<SiteCheckReason, "import_in_progress" | "already_current">,
  string
> = {
  map_on_other_site: "The graph's map_id belongs to a map of another site.",
  replaced_map: "This map was replaced by a newer one. Make that map current first.",
  map_id_conflict: "The point cloud is the current map's, but the graph names a different map_id.",
  second_graph: "The current map already has a different graph (graph_id). A map has one graph.",
};

/** F-15a (Technical Plan §12): the editor's import refusals. */
const EDITOR_REASON_DETAIL: Record<EditorCheckReason, string> = {
  map_changed: "The site's map changed while this import was running. Start the import again.",
  edits_present:
    "This point cloud is the current map's, and the map has published edits. A robot's changed graph is reviewed, not imported.",
  use_robot_review:
    "This point cloud is the current map's. A robot's changed graph is reviewed onto the draft: use Robot graph only (POST …/robot-reviews).",
  remap_unconfirmed:
    "This point cloud replaces the current map, whose zones, notes or docks stay behind. Confirm what stays behind.",
  remap_counts_changed:
    "The current map's zones, notes or docks changed since you confirmed them. Check the list again.",
};

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

function personOf(request: FastifyRequest): string {
  const id = request.principal?.personId;
  if (id === undefined) throw new Error("map route without a person");
  return id;
}

function tenantOf(request: FastifyRequest): string {
  const id = request.principal?.tenantId;
  if (id === undefined || id === null) throw new Error("map route without a tenant");
  return id;
}

function needSigner(signer: FileSigner | undefined): FileSigner {
  if (signer === undefined) {
    throw new ProblemError("service-unavailable", "Object storage is not configured.");
  }
  return signer;
}

/** The graph file's bytes, or a graph_invalid refusal; the size is checked by checkPoseGraph. */
function decodeGraph(fileBase64: string): Buffer | Refusal {
  if (fileBase64.length % 4 !== 0 || !BASE64.test(fileBase64)) {
    return { code: "graph_invalid", detail: "The graph file is not valid base64." };
  }
  return Buffer.from(fileBase64, "base64");
}

function refused(reasons: ProblemReason[]): ProblemError {
  return new ProblemError("map-import-refused", undefined, reasons);
}

function headerOut(h: GraphHeader): Static<typeof GraphHeaderSchema> {
  return {
    graphId: h.graph_id,
    graphName: h.graph_name,
    mapId: h.map_id,
    mapName: h.map_name,
    nextNodeId: h.next_node_id,
  };
}

const iso = (value: string | Date): string => new Date(value).toISOString();

export function mapRoutes({ signer, maxPcdBytes }: MapRouteOptions) {
  return (app: FastifyInstance) => {
    const r = app.withTypeProvider<TypeBoxTypeProvider>();

    r.post(
      "/v1/sites/:siteId/map-imports",
      {
        bodyLimit: MAP_IMPORT_BODY_LIMIT,
        config: {
          auth: { authority: "tenant", capability: manage },
          audit: { action: "maps.import.requested" },
        },
        schema: {
          summary: "Check a robot's point cloud and pose graph and start their import (F-13)",
          security: [{ consoleSession: [] }],
          params: SiteParams,
          body: CreateMapImportBody,
          response: { 201: CreatedImportSchema },
        },
      },
      async (request, reply) => {
        const { siteId } = request.params;
        const { pcd, graph, remapConfirmed } = request.body;
        const tenantId = tenantOf(request);
        const personId = personOf(request);

        // The graph checks (§3) run before the transaction: they read only the body.
        const refusals: ProblemReason[] = [];
        if (pcd.size > maxPcdBytes) {
          refusals.push({
            code: "pcd_too_large",
            detail: `The point cloud is ${pcd.size} bytes; the limit is ${maxPcdBytes} bytes.`,
          });
        }
        const decoded = decodeGraph(graph.fileBase64);
        const bytes = Buffer.isBuffer(decoded) ? decoded : null;
        const check = bytes === null ? null : checkPoseGraph(bytes);
        if (!Buffer.isBuffer(decoded)) refusals.push(decoded);
        else if (check !== null && !check.ok) refusals.push(...check.refusals);
        const parsed = check !== null && check.ok ? check : null;

        const pcdSha256 = Buffer.from(pcd.sha256, "hex");
        const graphSha256 = bytes === null ? null : createHash("sha256").update(bytes).digest();

        const importId = randomUUID();
        try {
          const created = await request.tenantTx(async (q) => {
            await assertSite(q, siteId);
            const reasons = await siteChecks(q, {
              siteId,
              pcdSha256,
              graphSha256,
              robotMapId: parsed?.header.map_id ?? null,
              robotGraphId: parsed?.header.graph_id ?? null,
              excludeImport: null,
            });
            if (reasons.includes("import_in_progress")) {
              throw await importInProgress(q, siteId);
            }
            for (const reason of reasons) {
              if (reason !== "already_current" && reason !== "import_in_progress") {
                refusals.push({ code: reason, detail: SITE_REASON_DETAIL[reason] });
              }
            }
            // F-15a: the editor's checks, run again by the commit (Technical Plan §12).
            for (const reason of await editorChecks(q, siteId, pcdSha256, remapConfirmed ?? null)) {
              // The same file again is already-current, not a robot review.
              if (reason === "use_robot_review" && reasons.includes("already_current")) continue;
              refusals.push({ code: reason, detail: EDITOR_REASON_DETAIL[reason] });
            }
            if (refusals.length > 0 || parsed === null || bytes === null || graphSha256 === null) {
              throw refused(refusals);
            }
            if (reasons.includes("already_current")) {
              throw new ProblemError(
                "already-current",
                "This point cloud and graph are already the current version.",
              );
            }

            // The current Map's base: a new version of that Map, nothing to upload (§2).
            const current = await currentBase(q, siteId);
            const sameCloud = current !== null && current.sha256.equals(pcdSha256);
            const mapId = sameCloud ? current.mapId : randomUUID();
            const incomingKey = sameCloud
              ? null
              : `t/${tenantId}/sites/${siteId}/maps/${mapId}/incoming/${importId}.pcd`;
            const upload =
              incomingKey === null
                ? null
                : await needSigner(signer).signUpload(incomingKey, pcd.size);
            const baseVersionId = await currentVersionId(q, siteId);
            recordImport(q, {
              importId,
              siteId,
              mapId,
              baseVersionId,
              remapConfirmed: remapConfirmed ?? null,
              extraKeys: parsed.extraKeys,
              pcd: {
                fileName: pcd.fileName,
                size: pcd.size,
                sha256: pcdSha256,
                points: pcd.points,
              },
              graph: {
                fileName: graph.fileName,
                bytes,
                sha256: graphSha256,
                header: parsed.header,
                edgeSettings: parsed.graph.edge_settings,
                rows: parsed.rows,
                warnings: parsed.warnings,
              },
              incomingKey,
              linkSignedAt: upload === null ? null : new Date(),
              createdBy: personId,
              correlationId: request.id,
            });
            return { upload, warnings: parsed.warnings };
          });
          request.log.info(
            {
              event: "maps.import.requested",
              tenant_id: tenantId,
              site_id: siteId,
              import_id: importId,
            },
            "map import requested",
          );
          return await reply.code(201).send({
            importId,
            state: "awaiting_upload" as const,
            upload: created.upload,
            warnings: created.warnings,
          });
        } catch (err) {
          // Another import of the site was recorded meanwhile (the partial unique index).
          if (pgCode(err) === "23505") {
            throw await request.tenantTx((q) => importInProgress(q, siteId));
          }
          throw err;
        }
      },
    );

    r.delete(
      "/v1/sites/:siteId/map-imports/:importId",
      {
        config: {
          auth: { authority: "tenant", capability: manage },
          audit: { action: "maps.import.cancelled" },
        },
        schema: {
          summary: "Cancel a map import still awaiting its upload (F-13)",
          security: [{ consoleSession: [] }],
          params: ImportParams,
          response: { 204: NoContent },
        },
      },
      async (request, reply) => {
        const { siteId, importId } = request.params;
        // The expiry sweep (P4) deletes any object uploaded to the incoming key.
        await request.tenantTx((q) => cancelImport(q, siteId, importId));
        request.log.info(
          {
            event: "maps.import.cancelled",
            tenant_id: tenantOf(request),
            site_id: siteId,
            import_id: importId,
          },
          "map import cancelled",
        );
        return reply.code(204).send(null);
      },
    );

    // After the cancel route: the audit coverage drivers run in this order, and
    // the cancel driver frees site 2 before the upload driver records there.
    r.post(
      "/v1/sites/:siteId/map-imports/:importId/uploaded",
      {
        config: {
          auth: { authority: "tenant", capability: manage },
          audit: { action: "maps.import.uploaded" },
        },
        schema: {
          summary: "Report a map import's upload and start its verification (F-13)",
          security: [{ consoleSession: [] }],
          params: ImportParams,
          response: { 200: UploadedSchema },
        },
      },
      async (request) => {
        const { siteId, importId } = request.params;
        const personId = personOf(request);
        const result = await request.tenantTx((q) => markUploaded(q, siteId, importId, personId));
        if (result.queued) {
          request.log.info(
            {
              event: "maps.import.uploaded",
              tenant_id: tenantOf(request),
              site_id: siteId,
              import_id: importId,
            },
            "map import uploaded; verification queued",
          );
        }
        return {
          importId,
          state: result.state as Static<typeof UploadedSchema>["state"],
        };
      },
    );

    r.get(
      "/v1/sites/:siteId/map-imports/:importId",
      {
        config: { auth: { authority: "tenant", capability: manage }, audit: "none" },
        schema: {
          summary: "A map import's state and failure reason (F-13)",
          security: [{ consoleSession: [] }],
          params: ImportParams,
          response: { 200: ImportSchema },
        },
      },
      async (request) => {
        const { siteId, importId } = request.params;
        const row = await request.tenantTx((q) => importState(q, siteId, importId));
        return {
          importId: row.id,
          state: row.state as Static<typeof ImportSchema>["state"],
          failureReason: row.failure_reason,
          failureDetail: row.failure_detail ?? null,
          versionNumber: row.version_number,
        };
      },
    );

    r.get(
      "/v1/sites/:siteId/maps",
      {
        config: { auth: { authority: "tenant", capability: view }, audit: "none" },
        schema: {
          summary: "A site's maps, the current one first, with their versions (F-13)",
          security: [{ consoleSession: [] }],
          params: SiteParams,
          response: { 200: MapListSchema },
        },
      },
      async (request) => {
        const { siteId } = request.params;
        const { rows, periods } = await request.tenantTx(async (q) => {
          await assertSite(q, siteId);
          return { rows: await listMaps(q, siteId), periods: await sitePeriods(q, siteId) };
        });
        return {
          currentMapId: rows.find((m) => m.is_current)?.id ?? null,
          periods,
          maps: rows.map((m) => ({
            id: m.id,
            robotMapId: m.robot_map_id,
            robotGraphId: m.robot_graph_id,
            replacedBy: m.replaced_by_map_id,
            currentVersion: m.current_version,
            versions: m.versions.map((v) => ({
              number: v.number,
              origin: v.origin as Static<typeof VersionOrigin>,
              note: v.note ?? null,
              createdAt: iso(v.createdAt),
              createdBy: v.createdBy,
            })),
          })),
        };
      },
    );

    r.get(
      "/v1/sites/:siteId/map-versions/:number",
      {
        config: { auth: { authority: "tenant", capability: view }, audit: "none" },
        schema: {
          summary:
            "A map version: header, warnings, base, display grid and route graph counts (F-13)",
          security: [{ consoleSession: [] }],
          params: VersionParams,
          response: { 200: VersionSchema },
        },
      },
      async (request) => {
        const { siteId, number } = request.params;
        const v = await request.tenantTx((q) => versionDetail(q, siteId, number));
        const g = v.grid;
        const gridUrl =
          g !== null && g.state === "ready" && g.object_key !== null && signer !== undefined
            ? await signer.sign(g.object_key, "image/png")
            : null;
        const groundUrl =
          g !== null && g.state === "ready" && g.ground_key !== null && signer !== undefined
            ? await signer.sign(g.ground_key, "application/octet-stream")
            : null;
        return {
          number: v.number,
          mapId: v.map_id,
          origin: v.origin as Static<typeof VersionOrigin>,
          madeCurrentFrom: v.made_current_from,
          graphHeader: headerOut(v.graph_header),
          warnings: v.warnings,
          settings: { assumedRobotSpeedMps: v.settings.assumed_robot_speed_mps },
          findings: (v.findings ?? null) as Static<typeof VersionSchema>["findings"],
          base: {
            fileName: v.base_file_name,
            size: Number(v.base_size),
            sha256: v.base_sha256.toString("hex"),
            points: v.base_points,
          },
          grid:
            g === null
              ? null
              : {
                  state: g.state as "pending" | "ready" | "failed",
                  warnings: g.warnings,
                  url: gridUrl,
                  width: g.width,
                  height: g.height,
                  resolutionM: g.resolution_m,
                  originX: g.origin_x,
                  originY: g.origin_y,
                  groundUrl,
                },
          nodeCount: v.node_count,
          edgeCount: v.edge_count,
          poiCount: v.poi_count,
          blindEdges: v.blind_edges.map(([a, b]) => ({ a, b })),
          speedEdges: v.speed_edges,
        };
      },
    );

    r.get(
      "/v1/sites/:siteId/map-versions/:number/graph",
      {
        config: { auth: { authority: "tenant", capability: view }, audit: "none" },
        schema: {
          summary: "A map version's route graph: nodes and undirected edges (F-13)",
          security: [{ consoleSession: [] }],
          params: VersionParams,
          response: { 200: GraphSchema },
        },
      },
      async (request) => {
        const g = await request.tenantTx((q) =>
          versionGraph(q, request.params.siteId, request.params.number),
        );
        return {
          nodes: g.nodes,
          edges: g.edges,
          settings: g.settings,
          header: g.header,
          extraKeys: g.extraKeys,
        };
      },
    );

    r.get(
      "/v1/sites/:siteId/map-versions/:number/export/graph",
      {
        config: { auth: { authority: "tenant", capability: view }, audit: "none" },
        schema: {
          summary:
            "Download for viewing, not a handover: a signed link to a map version's graph file as stored (F-13; F-15a §9)",
          security: [{ consoleSession: [] }],
          params: VersionParams,
          response: { 200: DownloadLinkSchema },
        },
      },
      async (request) => {
        const { siteId, number } = request.params;
        const file = await request.tenantTx((q) => versionGraphFile(q, siteId, number));
        return {
          url: await needSigner(signer).sign(file.key, "application/json", {
            fileName: file.fileName,
          }),
        };
      },
    );

    r.post(
      "/v1/sites/:siteId/map-versions/:number/export/cloud",
      {
        config: {
          auth: { authority: "tenant", capability: manage },
          audit: { action: "maps.cloud.exported" },
        },
        schema: {
          summary: "A signed link to a map version's point cloud, exactly as uploaded (F-13)",
          security: [{ consoleSession: [] }],
          params: VersionParams,
          response: { 200: DownloadLinkSchema },
        },
      },
      async (request) => {
        const { siteId, number } = request.params;
        const link = needSigner(signer);
        const file = await request.tenantTx((q) => exportCloud(q, siteId, number));
        return {
          url: await link.sign(file.key, "application/octet-stream", { fileName: file.fileName }),
        };
      },
    );

    // F-15a (plan item 31; design §11, F15a-R7, R12): make-current is replaced by
    // rollback through the draft. The route stays in /v1 and answers 409 with a
    // pointer; its 200 response stays documented, so the OpenAPI change is an addition.
    r.post(
      "/v1/sites/:siteId/map-versions/:number/make-current",
      {
        config: { auth: { authority: "tenant", capability: manage }, audit: "none" },
        schema: {
          summary:
            "Replaced by rollback (F-15a): answers 409 map-make-current-replaced. Load the version into the draft with POST …/rollback, then publish",
          security: [{ consoleSession: [] }],
          params: VersionParams,
          response: { 200: MadeCurrentSchema },
        },
      },
      (request) =>
        // Through tenantTx, so the route's capability check runs first.
        request.tenantTx(() =>
          Promise.reject(
            new ProblemError(
              "map-make-current-replaced",
              "Making a version current again is replaced by rollback: load the version into the map's draft (POST /v1/sites/{siteId}/map-versions/{n}/rollback) and publish it.",
            ),
          ),
        ),
    );
  };
}
