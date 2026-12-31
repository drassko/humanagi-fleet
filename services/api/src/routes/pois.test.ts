// Synthetic test data (CLAUDE.md §5.2): tenant, site, version and POI rows are made up; the
// sensor platform type view is the shared A2W_KIT, whose values come from the real descriptors.
/**
 * F-15d (plan item 26): both POI reads answer with the new fields: a version's
 * POIs with their capture settings (non-empty maps survive the response
 * serializer), and the platform types with each slot's sensor type and POI action.
 */
import { Writable } from "node:stream";
import { parseDescriptor, type Descriptor } from "@humanagi/sensor-schema";
import { LAUNCH_DESCRIPTORS_DIR, loadDescriptorDir } from "@humanagi/sensor-schema/node";
import { createLogger } from "@humanagi/shared";
import type { Grant } from "@humanagi/shared/access";
import { MemoryLiveBus } from "@humanagi/shared/live";
import { encodeLiveEvent } from "@humanagi/shared/live/schema";
import { A2W_KIT } from "@humanagi/shared/maps/editor/fixtures";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildServer } from "../server.js";
import { FakeDb, fakeTenantSession, TEST_AUTH } from "../testing/fakes.js";

const SITE = "5a1e0c4b-7d2a-4f3e-8b6c-1a2b3c4d5e01";
const VERSION = "4b000000-0000-4000-8000-000000000001";
const POI = "7a000000-0000-4000-8000-000000000001";
const NOW = new Date("2026-12-31T12:00:00Z");

const TASKS = {
  thermal: {
    action: "capture",
    params: { emissivity: 0.85 },
    effective: {
      emissivity: 0.85,
      frames: 1,
      interval_ms: 6000,
      reflected_temp_c: null,
      transmissivity: 1,
    },
    sensorType: { id: "optris.pi-thermal", version: "1.0" },
  },
};

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

/** The real launch descriptors as catalogue rows. */
async function catalogueRows(): Promise<
  { id: string; major: number; version: string; body: Descriptor }[]
> {
  const out = [];
  for (const { text } of await loadDescriptorDir(LAUNCH_DESCRIPTORS_DIR)) {
    const body = parseDescriptor(text) as Descriptor;
    out.push({
      id: body.id,
      major: Number(body.version.split(".")[0]),
      version: body.version,
      body,
    });
  }
  return out;
}

async function start() {
  const rows = await catalogueRows();
  const db = new FakeDb();
  db.onQuery = (text, params) => {
    if (text.includes("app.current_grants()")) return undefined;
    if (text.includes("FROM app.map_versions WHERE site_id")) return [{ id: VERSION }];
    if (text.includes("FROM app.map_pois")) {
      return [
        {
          poi_id: POI,
          node_id: 6,
          name: "Burner pipe",
          type_id: A2W_KIT.id,
          type_major: 1,
          aim: [{ capture: ["thermal"] }],
          tasks: TASKS,
        },
      ];
    }
    if (text.includes("sensor_platform_assignments")) return [{ id: A2W_KIT.id, major: 1 }];
    if (text.includes("FROM app.sensor_descriptors")) {
      const ids = params[0] as string[];
      return rows.filter((r) => ids.includes(r.id));
    }
    return [];
  };
  const tenantId = db.addTenant("Tenant (synthetic)").tenantId;
  app = await buildServer({
    config: { nodeEnv: "production", auth: TEST_AUTH },
    db,
    live: { bus: new MemoryLiveBus(encodeLiveEvent) },
    logger: createLogger("api", new Writable({ write: (_c, _e, cb) => cb() })),
    now: () => NOW,
  });
  await app.ready();
  const headers = (grants: Grant[]) =>
    fakeTenantSession(db, { tenantId, grants, now: NOW }).headers;
  return { headers };
}

describe("POI reads (F-15d)", () => {
  it("serves a version's POIs with their capture settings", async () => {
    const { headers } = await start();
    const res = await (app as FastifyInstance).inject({
      method: "GET",
      url: `/v1/sites/${SITE}/map-versions/3/pois`,
      headers: headers([{ role: "viewer", siteId: SITE }]),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ items: { tasks: unknown }[] }>();
    expect(body.items[0]?.tasks).toEqual(TASKS);
  });

  it("serves each slot's sensor type and POI action", async () => {
    const { headers } = await start();
    const res = await (app as FastifyInstance).inject({
      method: "GET",
      url: `/v1/sites/${SITE}/sensor-platform-types`,
      headers: headers([{ role: "site_manager", siteId: SITE }]),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json<{ items: unknown[] }>().items).toEqual([A2W_KIT]);
  });
});
