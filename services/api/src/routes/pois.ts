/**
 * The F-15b reads (design TP §8; plan item 11): a version's POI placements
 * (`fleet.view`: the live map and the editor) and the sensor platform types
 * the aim checks use (`maps.manage`: the editor). Both read only.
 */
import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import type { FastifyInstance } from "fastify";
import { versionLayers } from "../db/map-editor.js";
import { sensorPlatformTypes } from "../db/sensor-catalogue.js";
import { VersionParams } from "./map-schemas.js";
import {
  SensorPlatformTypesQuery,
  SensorPlatformTypesSchema,
  VersionPoisSchema,
} from "./poi-schemas.js";
import { SiteParams } from "./schemas.js";

const manage = { name: "maps.manage" as const, level: "site" as const, siteParam: "siteId" };
const view = { name: "fleet.view" as const, level: "site" as const, siteParam: "siteId" };

export function poiRoutes() {
  return (app: FastifyInstance) => {
    const r = app.withTypeProvider<TypeBoxTypeProvider>();

    r.get(
      "/v1/sites/:siteId/map-versions/:number/pois",
      {
        config: { auth: { authority: "tenant", capability: view }, audit: "none" },
        schema: {
          summary: "A map version's points of interest (F-15b)",
          security: [{ consoleSession: [] }],
          params: VersionParams,
          response: { 200: VersionPoisSchema },
        },
      },
      async (request) => {
        const { siteId, number } = request.params;
        const layers = await request.tenantTx((q) => versionLayers(q, siteId, number));
        return { items: layers.pois };
      },
    );

    r.get(
      "/v1/sites/:siteId/sensor-platform-types",
      {
        config: { auth: { authority: "tenant", capability: manage }, audit: "none" },
        schema: {
          summary:
            "The sensor platform types POI aims can use: the tenant's kits and any named (F-15b)",
          security: [{ consoleSession: [] }],
          params: SiteParams,
          querystring: SensorPlatformTypesQuery,
          response: { 200: SensorPlatformTypesSchema },
        },
      },
      async (request) => {
        const extra = (request.query.ids ?? "")
          .split(",")
          .filter((x) => x !== "")
          .map((x) => {
            const at = x.lastIndexOf("@");
            return { id: x.slice(0, at), major: Number(x.slice(at + 1)) };
          });
        return { items: await request.tenantTx((q) => sensorPlatformTypes(q, extra)) };
      },
    );
  };
}
