// Synthetic test data (CLAUDE.md §5.2): sites, ids, keys and hashes; the route
// rows come from the real reduced fixture of site C.
/**
 * Committed map versions for tests that need them (F-13 plan P5): a new site of
 * the tenant with two versions of one Map on one cloud, committed as the worker
 * does (`app.map_import_commit` as humanagi_owner under the tenant, the system
 * as the actor).
 */
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { checkPoseGraph } from "@humanagi/shared/maps";
import type pg from "pg";
import type { Db } from "../../../src/db/index.js";
import { currentVersionId, recordImport } from "../../../src/db/maps.js";
import { SEED, seedSite } from "../fixtures/synthetic/tenants.js";

const GRAPH = readFileSync(
  fileURLToPath(
    new URL("../../../../../packages/shared/fixtures/maps/site-c/graph.json", import.meta.url),
  ),
);
const CHECK = checkPoseGraph(GRAPH);
if (!CHECK.ok) throw new Error("fixture site C is refused");
const SITE_C = CHECK;

const sha = (s: string): Buffer => createHash("sha256").update(s).digest();

/** A new site with versions 1 and 2 of one Map; returns the site and the Map. */
export async function seedMapSite(
  superuser: pg.Client,
  db: Db,
  tenantId: string,
  personId: string,
): Promise<{ siteId: string; mapId: string }> {
  const ctx = () => ({
    tenantId,
    requestId: `test-${randomUUID()}`,
    actor: { kind: "system" as const },
  });
  const siteId = await db.tx(
    ctx(),
    (q) => seedSite(q, tenantId, `Map site ${randomUUID().slice(0, 8)}`),
    SEED,
  );
  const mapId = randomUUID();
  for (const graph of ["graph-1", "graph-2"]) {
    const importId = randomUUID();
    await db.tx(ctx(), async (q) => {
      // F-15a: the site's current version when requested (null for the first import).
      const baseVersionId = await currentVersionId(q, siteId);
      recordImport(q, {
        importId,
        siteId,
        mapId,
        baseVersionId,
        remapConfirmed: null,
        extraKeys: [],
        pcd: { fileName: "site.pcd", size: 1200, sha256: sha("cloud-1"), points: 100 },
        graph: {
          fileName: "site.json",
          bytes: Buffer.from(graph),
          sha256: sha(graph),
          header: { ...SITE_C.header, map_id: null, graph_id: null },
          edgeSettings: undefined,
          rows: SITE_C.rows,
          warnings: SITE_C.warnings,
        },
        incomingKey: `t/${tenantId}/sites/${siteId}/maps/${mapId}/incoming/${importId}.pcd`,
        linkSignedAt: new Date(),
        createdBy: personId,
        correlationId: "test-seed",
      });
    });
    await superuser.query(
      "UPDATE app.map_imports SET state = 'verifying', uploaded_at = now() WHERE id = $1",
      [importId],
    );
    await superuser.query("BEGIN");
    try {
      await superuser.query("SET LOCAL ROLE humanagi_owner");
      await superuser.query(
        `SELECT set_config('app.tenant_id', $1, true), set_config('app.actor_kind', 'system', true),
                set_config('app.request_id', $2, true)`,
        [tenantId, `seed-${importId}`],
      );
      await superuser.query("SELECT app.map_import_commit($1, $2)", [
        importId,
        {
          object_key: `t/${tenantId}/sites/${siteId}/maps/${mapId}/bases/b.pcd`,
          size: 1200,
          point_count: 100,
          bounds: { min_x: 0 },
          pcd_header: { VERSION: "0.7" },
          graph_file_key: `t/${tenantId}/sites/${siteId}/maps/${mapId}/graphs/${importId}.json`,
        },
      ]);
      await superuser.query("COMMIT");
    } catch (err) {
      await superuser.query("ROLLBACK");
      throw err;
    }
  }
  return { siteId, mapId };
}
