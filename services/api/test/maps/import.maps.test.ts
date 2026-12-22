// Synthetic test data (CLAUDE.md §5.2): tenants, sites and people; the clouds and
// graphs are the real reduced fixtures A and C (packages/shared/fixtures/maps).
/**
 * Map imports against the running stack (F-13 plan P4; design §2, §3, §8): the
 * browser's three calls through Nginx with a real signed PUT, and the worker's
 * map.import and map.grid jobs.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BASE,
  call,
  download,
  ended,
  fixture,
  gridDone,
  importBody,
  importMap,
  stack,
  tenant,
  upload,
  type Created,
  type Stack,
} from "./support.js";

let s: Stack;

beforeAll(async () => {
  s = await stack();
});

afterAll(async () => {
  await s.close();
});

const cloudA = fixture("site-a/cloud.pcd");
const graphA = fixture("site-a/graph.json");
const cloudC = fixture("site-c/cloud.pcd");
const graphC = fixture("site-c/graph.json");
const graphCHeader = fixture("site-c-header/graph.json");

describe("importing a map through the stack", () => {
  it("imports fixtures A and C: committed, a new Map each, a ready display grid behind a signed link", async () => {
    const t = await tenant(s);
    for (const [site, cloud, graph, nodes] of [
      [t.sites[0], cloudA, graphA, 126],
      [t.sites[1], cloudC, graphC, 38],
    ] as const) {
      const { result } = await importMap(t, site, cloud, graph);
      expect(result).toMatchObject({ state: "committed", failureReason: null, versionNumber: 1 });
      const version = await gridDone(t, site, 1);
      expect(version.nodeCount).toBe(nodes);
      expect(version.grid).toMatchObject({ state: "ready", warnings: [] });
      const png = await fetch(`${BASE}${version.grid?.url ?? ""}`);
      expect(png.status).toBe(200);
      expect(png.headers.get("content-type")).toBe("image/png");
      const bytes = Buffer.from(await png.arrayBuffer());
      expect(bytes.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    }
  });

  it("adds a version for a new graph on the current Map's cloud, with no upload (fixture C with its header)", async () => {
    const t = await tenant(s);
    const site = t.sites[0];
    await importMap(t, site, cloudC, graphC);
    const { created, result } = await importMap(t, site, cloudC, graphCHeader);
    expect(created.upload).toBeNull();
    expect(result).toMatchObject({ state: "committed", versionNumber: 2 });
    const maps = await call<{ maps: { versions: unknown[] }[] }>(
      t,
      "GET",
      `/v1/sites/${site}/maps`,
    );
    expect(maps.body.maps).toHaveLength(1);
    expect(maps.body.maps[0]?.versions).toHaveLength(2);
  });

  it("fails a corrupted upload with upload_mismatch and records no version", async () => {
    const t = await tenant(s);
    const corrupted = Buffer.from(cloudC);
    corrupted[corrupted.length - 5] = (corrupted[corrupted.length - 5] ?? 0) ^ 0xff;
    const { result } = await importMap(t, t.sites[0], cloudC, graphC, corrupted);
    expect(result).toMatchObject({ state: "failed", failureReason: "upload_mismatch" });
    const maps = await call<{ maps: unknown[] }>(t, "GET", `/v1/sites/${t.sites[0]}/maps`);
    expect(maps.body.maps).toEqual([]);
  });

  it("a retry of a committed import's job only completes the job", async () => {
    const t = await tenant(s);
    const { created } = await importMap(t, t.sites[0], cloudC, graphC);
    // Enqueue in the tenant's context, as api would.
    await s.superuser.query("BEGIN");
    await s.superuser.query(
      "SELECT set_config('app.tenant_id', $1, true), set_config('app.request_id', 'test-retry', true)",
      [t.tenantId],
    );
    const enq = await s.superuser.query<{ id: string }>(
      "SELECT app.job_enqueue('map.import', $1::jsonb) AS id",
      [JSON.stringify({ importId: created.importId, requestedBy: t.tenantId })],
    );
    await s.superuser.query("COMMIT");
    const jobId = enq.rows[0]?.id as string;
    const started = Date.now();
    let state = "";
    while (Date.now() - started < 60_000) {
      const r = await s.superuser.query<{ state: string }>(
        "SELECT state FROM app.job_slots WHERE id = $1",
        [jobId],
      );
      state = r.rows[0]?.state ?? "gone";
      if (state === "completed" || state === "dead") break;
      await new Promise((res) => setTimeout(res, 500));
    }
    expect(state).toBe("completed");
    const after = await call(t, "GET", `/v1/sites/${t.sites[0]}/map-imports/${created.importId}`);
    expect(after.body).toMatchObject({ state: "committed", versionNumber: 1 });
    const versions = await s.superuser.query(
      "SELECT count(*)::int AS n FROM app.map_versions WHERE tenant_id = $1",
      [t.tenantId],
    );
    expect(versions.rows).toEqual([{ n: 1 }]);
  });

  it("fails at commit when another site committed the same robot map meanwhile (map_on_other_site)", async () => {
    const t = await tenant(s);
    // Site 2 starts first: nothing else holds the map_id yet, so the request passes.
    const pending = await call<Created>(
      t,
      "POST",
      `/v1/sites/${t.sites[1]}/map-imports`,
      importBody(cloudC, graphCHeader),
    );
    expect(pending.status).toBe(201);
    // Site 1 imports the same robot map and commits it.
    const first = await importMap(t, t.sites[0], cloudC, graphCHeader);
    expect(first.result.state).toBe("committed");
    // Site 2's upload then reaches the worker, whose re-check at commit refuses it.
    const link = pending.body.upload;
    if (link === null) throw new Error("site 2 needs an upload");
    expect(await upload(link, cloudC)).toBe(200);
    const id = pending.body.importId;
    expect(
      (await call(t, "POST", `/v1/sites/${t.sites[1]}/map-imports/${id}/uploaded`)).status,
    ).toBe(200);
    expect(await ended(t, t.sites[1], id)).toMatchObject({
      state: "failed",
      failureReason: "map_on_other_site",
    });
  });

  it("lets a graph file of almost 4 MiB through Nginx to api", async () => {
    const t = await tenant(s);
    const graph = JSON.parse(graphC.toString("utf8")) as Record<string, unknown>;
    const base = Buffer.byteLength(JSON.stringify(graph));
    graph["padding"] = "x".repeat(4 * 1024 * 1024 - base - 64);
    const big = Buffer.from(JSON.stringify(graph));
    expect(big.length).toBeGreaterThan(4 * 1024 * 1024 - 100);
    expect(big.length).toBeLessThanOrEqual(4 * 1024 * 1024);
    const res = await call<Created>(
      t,
      "POST",
      `/v1/sites/${t.sites[0]}/map-imports`,
      importBody(cloudC, big),
    );
    expect(res.status).toBe(201);
    expect(res.body.warnings.map((w) => w.code)).toContain("unknown_keys");
    expect(
      (await call(t, "DELETE", `/v1/sites/${t.sites[0]}/map-imports/${res.body.importId}`)).status,
    ).toBe(204);
  });

  it("exports both files byte for byte under their original names (A, C and C with its header) (P5)", async () => {
    const t = await tenant(s);
    const cases = [
      {
        site: t.sites[0],
        cloud: cloudA,
        graph: graphA,
        names: { pcd: "site-a.pcd", graph: "site-a.json" },
      },
      {
        site: t.sites[1],
        cloud: cloudC,
        graph: graphC,
        names: { pcd: "site-c.pcd", graph: "site-c.json" },
      },
      // On C's cloud: version 2 of the same Map, with the header graph.
      {
        site: t.sites[1],
        cloud: cloudC,
        graph: graphCHeader,
        names: { pcd: "site-c.pcd", graph: "site-c-header.json" },
      },
    ];
    for (const c of cases) {
      const { result } = await importMap(t, c.site, c.cloud, c.graph, c.cloud, c.names);
      expect(result.state).toBe("committed");
      const n = result.versionNumber as number;
      const cloud = await call<{ url: string }>(
        t,
        "POST",
        `/v1/sites/${c.site}/map-versions/${n}/export/cloud`,
      );
      expect(cloud.status).toBe(200);
      const pcd = await download(cloud.body.url);
      expect(pcd.status).toBe(200);
      expect(pcd.bytes.equals(c.cloud)).toBe(true);
      // The base keeps the name of the import that created it.
      expect(pcd.disposition).toBe(
        `attachment; filename="${c === cases[2] ? "site-c.pcd" : c.names.pcd}"`,
      );
      const graph = await call<{ url: string }>(
        t,
        "GET",
        `/v1/sites/${c.site}/map-versions/${n}/export/graph`,
      );
      const json = await download(graph.body.url);
      expect(json.bytes.equals(c.graph)).toBe(true);
      expect(json.disposition).toBe(`attachment; filename="${c.names.graph}"`);
    }
  });

  it("makes an earlier version current again under the next number (P5)", async () => {
    const t = await tenant(s);
    const site = t.sites[0];
    await importMap(t, site, cloudC, graphC);
    await importMap(t, site, cloudC, graphCHeader);
    const made = await call<{ number: number }>(
      t,
      "POST",
      `/v1/sites/${site}/map-versions/1/make-current`,
    );
    expect(made).toMatchObject({ status: 200, body: { number: 3 } });
    // Version 3 is version 1's graph: its export is graph C exactly.
    const graph = await call<{ url: string }>(
      t,
      "GET",
      `/v1/sites/${site}/map-versions/3/export/graph`,
    );
    expect((await download(graph.body.url)).bytes.equals(graphC)).toBe(true);
    const again = await call(t, "POST", `/v1/sites/${site}/map-versions/3/make-current`);
    expect(again.status).toBe(409);
  });
});
