// Synthetic test data: not real people, tenants, sites, robots or captures (CLAUDE.md §5.2).
/**
 * The capture and upload reads over the in-memory database (F-12 §10): the
 * page shape, the cursor, the signed link (or null without object storage),
 * the 404 and the role check. The same reads against PostgreSQL are in
 * test/robots/captures.int.test.ts.
 */
import { Writable } from "node:stream";
import { createLogger } from "@humanagi/shared";
import { MemoryLiveBus } from "@humanagi/shared/live";
import { encodeLiveEvent } from "@humanagi/shared/live/schema";
import type { Grant } from "@humanagi/shared/access";
import type { FastifyInstance } from "fastify";
import type { Static } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { buildServer } from "../server.js";
import { FakeDb, fakeTenantSession, TEST_AUTH } from "../testing/fakes.js";
import type { CapturePageSchema, UploadStatusSchema } from "./robot-schemas.js";

const SITE = "5a1e0c4b-7d2a-4f3e-8b6c-1a2b3c4d5e01";
const ROBOT = "0b000000-0000-4000-8000-000000000001";
const RUN = "3f000000-0000-4000-8000-000000000001";
const POI = "9e000000-0000-4000-8000-000000000001";
const NOW = new Date("2026-12-19T10:00:00Z");
const BASE = `/v1/sites/${SITE}/robots/${ROBOT}`;

const capture = (n: number) => ({
  id: `ca000000-0000-4000-8000-00000000000${n}`,
  run_id: RUN,
  file_id: `capture-${n}`,
  poi_ref: n === 1 ? null : `POI-${n}`,
  task_ref: null,
  slot: "visual",
  output: "image",
  data_kind: "image",
  content_type: "image/jpeg",
  size: "80569",
  verified_at: new Date(`2026-12-19T09:5${n}:00Z`),
  verified_key: `2026-12-19 09:5${n}:00.123456+00`,
  object_key: `t/x/robots/${ROBOT}/runs/${RUN}/raw/ca000000-0000-4000-8000-00000000000${n}`,
  // F-15b: capture 3 linked, capture 2 unmatched, capture 1 not swept yet.
  link_poi_id: n === 3 ? POI : null,
  link_poi_name: n === 3 ? "Pump P-101" : null,
  link_method: n === 3 ? "node_given" : n === 2 ? "none" : null,
  link_reason: n === 2 ? "no_node_named" : null,
  link_reason_detail: n === 2 ? { label: "POI-2", v: 4 } : n === 3 ? {} : null,
});

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function start(opts: { objectStore?: boolean; here?: boolean } = {}) {
  const db = new FakeDb();
  const sql: { text: string; params: unknown[] }[] = [];
  db.onQuery = (text, params) => {
    if (text.includes("app.current_grants()")) return undefined;
    sql.push({ text, params });
    if (text.includes("AS ran_here")) {
      return params[0] === ROBOT ? [{ here: opts.here ?? true, ran_here: true }] : [];
    }
    if (text.includes("FROM app.captures c") && text.includes("ORDER BY c.verified_at DESC")) {
      const limit = params[2] as number;
      return [capture(3), capture(2), capture(1)].slice(0, limit);
    }
    if (text.includes("AS listed_files")) {
      return [
        { listed_files: "2", listed_bytes: "3145728", runs_awaiting: "1", kit_changed: true },
      ];
    }
    if (text.includes("FROM app.upload_refusals f")) {
      return [
        {
          run_id: RUN,
          file_id: "capture-4",
          reason: "FILE_SHA256_CONFLICT",
          count: 2,
          last_at: new Date("2026-12-19T09:58:00Z"),
        },
      ];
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
    ...(opts.objectStore
      ? {
          objectStore: {
            endpoint: "https://objectstore:9000",
            bucket: "humanagi",
            accessKey: "access-synthetic",
            secretKey: "secret-synthetic",
          },
        }
      : {}),
  });
  await app.ready();
  const get = (url: string, grants: Grant[] = [{ role: "viewer", siteId: SITE }]) =>
    (app as FastifyInstance).inject({
      method: "GET",
      url,
      headers: fakeTenantSession(db, { tenantId, grants, now: NOW }).headers,
    });
  return { get, sql };
}

describe("GET …/captures", () => {
  it("answers the newest captures with a cursor, and null links without object storage", async () => {
    const { get, sql } = await start();
    const res = await get(`${BASE}/captures?limit=2`);
    expect(res.statusCode).toBe(200);
    const body = res.json<Static<typeof CapturePageSchema>>();
    expect(body.items.map((i) => i.fileId)).toEqual(["capture-3", "capture-2"]);
    expect(body.items[0]).toEqual({
      id: "ca000000-0000-4000-8000-000000000003",
      runId: RUN,
      fileId: "capture-3",
      poi: "POI-3",
      task: null,
      slot: "visual",
      output: "image",
      dataKind: "image",
      contentType: "image/jpeg",
      size: 80569,
      verifiedAt: "2026-12-19T09:53:00.000Z",
      fileUrl: null,
      linkedPoi: { id: POI, name: "Pump P-101", method: "node_given" },
      poiReason: null,
    });
    expect(body.items[1]).toMatchObject({
      linkedPoi: null,
      poiReason: { code: "no_node_named", detail: { label: "POI-2", v: 4 } },
    });
    expect(body.nextCursor).not.toBeNull();
    // The cursor carries the microsecond key of the last row.
    await get(`${BASE}/captures?limit=2&cursor=${body.nextCursor ?? ""}`);
    const page = sql.filter((q) => q.text.includes("ORDER BY c.verified_at DESC")).at(-1);
    expect(page?.params.slice(3)).toEqual([
      "2026-12-19 09:52:00.123456+00",
      "ca000000-0000-4000-8000-000000000002",
    ]);
  });

  it("defaults to six and answers no cursor on the last page", async () => {
    const { get, sql } = await start();
    const body = (await get(`${BASE}/captures`)).json<Static<typeof CapturePageSchema>>();
    expect(body.items).toHaveLength(3);
    expect(body.nextCursor).toBeNull();
    // Not swept yet: both null, and the robot's text stays in `poi`.
    expect(body.items[2]).toMatchObject({ poi: null, linkedPoi: null, poiReason: null });
    expect(sql.find((q) => q.text.includes("ORDER BY c.verified_at DESC"))?.params[2]).toBe(7);
  });

  it("signs each link under /files/ when object storage is configured", async () => {
    const { get } = await start({ objectStore: true });
    const body = (await get(`${BASE}/captures`)).json<Static<typeof CapturePageSchema>>();
    expect(body.items[0]?.fileUrl).toMatch(
      /^\/files\/humanagi\/t\/x\/robots\/.+\?X-Amz-Algorithm=/,
    );
  });

  it("answers 404 for a robot the site may not show, and refuses a bad cursor", async () => {
    const { get } = await start();
    const other = `/v1/sites/${SITE}/robots/0b000000-0000-4000-8000-000000000009/captures`;
    expect((await get(other)).statusCode).toBe(404);
    expect((await get(`${BASE}/captures?cursor=nope`)).statusCode).toBe(400);
    expect((await get(`${BASE}/captures?limit=101`)).statusCode).toBe(400);
  });

  it("refuses a person without a grant at the site", async () => {
    const { get } = await start();
    const res = await get(`${BASE}/captures`, [
      { role: "viewer", siteId: "5a1e0c4b-7d2a-4f3e-8b6c-1a2b3c4d5e09" },
    ]);
    expect(res.statusCode).toBe(403);
  });
});

describe("GET …/uploads", () => {
  it("answers the backlog, the kit change and the refusals", async () => {
    const { get } = await start();
    const res = await get(`${BASE}/uploads`);
    expect(res.statusCode).toBe(200);
    expect(res.json<Static<typeof UploadStatusSchema>>()).toEqual({
      listedFiles: 2,
      listedBytes: 3145728,
      runsAwaiting: 1,
      kitChanged: true,
      refusals: [
        {
          runId: RUN,
          fileId: "capture-4",
          reason: "FILE_SHA256_CONFLICT",
          count: 2,
          lastAt: "2026-12-19T09:58:00.000Z",
        },
      ],
    });
  });

  it("asks for refusals of no run only on the robot's current site", async () => {
    const away = await start({ here: false });
    await away.get(`${BASE}/uploads`);
    expect(away.sql.find((q) => q.text.includes("FROM app.upload_refusals f"))?.params[2]).toBe(
      false,
    );
  });
});
