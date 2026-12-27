/**
 * A robot's captures and uploads on its site's page (F-12 §10): the verified
 * captures of its runs recorded at the site, newest first, each with a signed
 * link (§9), and what is still on the robot, with its refusals. Every tenant
 * role that may view the fleet may read them (`fleet.view`, CLAUDE.md §6).
 */
import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import type { FastifyInstance } from "fastify";
import {
  type CaptureRow,
  capturesPage,
  refusals,
  robotForCaptures,
  uploadStatus,
} from "../db/captures.js";
import type { FileSigner } from "../storage/sign.js";
import { decodeCursor, encodeCursor } from "./cursor.js";
import {
  CapturePageSchema,
  CaptureQuery,
  RobotParams,
  UploadStatusSchema,
} from "./robot-schemas.js";

export interface CaptureRouteOptions {
  /** Signs file links; without one (no object storage configured) `fileUrl` is null. */
  signer?: FileSigner | undefined;
}

const view = { name: "fleet.view" as const, level: "site" as const, siteParam: "siteId" };
const DEFAULT_CAPTURES = 6;

type LinkMethod = "poi_id" | "node_given" | "node_current_then";
type ReasonCode =
  | "poi_unknown"
  | "graph_mismatch"
  | "no_poi_at_node"
  | "no_node_named"
  | "name_repeated"
  | "no_poi_ref"
  | "no_version";

/** F-15b TP §7: the link row as `linkedPoi` and `poiReason`; both null while no row exists. */
export function poiLink(c: CaptureRow): {
  linkedPoi: { id: string; name: string; method: LinkMethod } | null;
  poiReason: { code: ReasonCode; detail: { n?: number; v?: number; label?: string } } | null;
} {
  if (c.link_method === null) return { linkedPoi: null, poiReason: null };
  if (c.link_reason === null && c.link_poi_id !== null) {
    return {
      linkedPoi: {
        id: c.link_poi_id,
        name: c.link_poi_name ?? "",
        method: c.link_method as LinkMethod,
      },
      poiReason: null,
    };
  }
  const raw = c.link_reason_detail ?? {};
  const detail: { n?: number; v?: number; label?: string } = {};
  if (typeof raw.n === "number") detail.n = raw.n;
  if (typeof raw.v === "number") detail.v = raw.v;
  if (typeof raw.label === "string") detail.label = raw.label;
  return { linkedPoi: null, poiReason: { code: c.link_reason as ReasonCode, detail } };
}

export function captureRoutes({ signer }: CaptureRouteOptions) {
  return (app: FastifyInstance) => {
    const r = app.withTypeProvider<TypeBoxTypeProvider>();

    r.get(
      "/v1/sites/:siteId/robots/:robotId/captures",
      {
        config: { auth: { authority: "tenant", capability: view }, audit: "none" },
        schema: {
          summary: "A robot's verified captures at a site, newest first (F-12)",
          security: [{ consoleSession: [] }],
          params: RobotParams,
          querystring: CaptureQuery,
          response: { 200: CapturePageSchema },
        },
      },
      async (request) => {
        const { siteId, robotId } = request.params;
        const limit = request.query.limit ?? DEFAULT_CAPTURES;
        const after = request.query.cursor ? decodeCursor(request.query.cursor) : undefined;
        const rows = await request.tenantTx(async (q) => {
          await robotForCaptures(q, siteId, robotId);
          return capturesPage(q, siteId, robotId, limit, after);
        });
        const page = rows.slice(0, limit);
        const last = page.at(-1);
        return {
          items: await Promise.all(
            page.map(async (c) => ({
              id: c.id,
              runId: c.run_id,
              fileId: c.file_id,
              poi: c.poi_ref,
              task: c.task_ref,
              slot: c.slot,
              output: c.output,
              dataKind: c.data_kind,
              contentType: c.content_type,
              size: Number(c.size),
              verifiedAt: c.verified_at.toISOString(),
              fileUrl: signer ? await signer.sign(c.object_key, c.content_type) : null,
              ...poiLink(c),
            })),
          ),
          nextCursor: rows.length > limit && last ? encodeCursor(last.verified_key, last.id) : null,
        };
      },
    );

    r.get(
      "/v1/sites/:siteId/robots/:robotId/uploads",
      {
        config: { auth: { authority: "tenant", capability: view }, audit: "none" },
        schema: {
          summary:
            "What a robot still has to upload for its runs at a site, and its refusals (F-12)",
          security: [{ consoleSession: [] }],
          params: RobotParams,
          response: { 200: UploadStatusSchema },
        },
      },
      (request) =>
        request.tenantTx(async (q) => {
          const { siteId, robotId } = request.params;
          const { here } = await robotForCaptures(q, siteId, robotId);
          const status = await uploadStatus(q, siteId, robotId);
          const refused = await refusals(q, siteId, robotId, here);
          return {
            listedFiles: Number(status.listed_files),
            listedBytes: Number(status.listed_bytes),
            runsAwaiting: Number(status.runs_awaiting),
            kitChanged: status.kit_changed,
            refusals: refused.map((f) => ({
              runId: f.run_id,
              fileId: f.file_id,
              reason: f.reason,
              count: f.count,
              lastAt: f.last_at.toISOString(),
            })),
          };
        }),
    );
  };
}
