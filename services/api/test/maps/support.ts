// Synthetic test data (CLAUDE.md §5.2): people, organizations, tenants and sites
// under example.test; the point clouds and graphs are the real reduced fixtures.
/**
 * Support for the map import stack tests (F-13 plan P4, `pnpm test:maps`), run
 * by the maps-test container on the internal network against the running
 * api, Nginx, object storage and worker. Requests go through
 * `https://nginx` with a real session cookie, as the console's would; the
 * upload is the signed PUT api returns.
 */
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readPcdHeader } from "@humanagi/shared/maps/pcd-header";
import type pg from "pg";
import { createDb, type Db } from "../../src/db/index.js";
import type { Oidc } from "../../src/auth/oidc.js";
import type { KeycloakAdmin } from "../../src/keycloak/admin-client.js";
import { connect, dbConfig } from "../db/support/connections.js";
import {
  SEED,
  seedGrant,
  seedMembership,
  seedSite,
  seedTenant,
} from "../db/fixtures/synthetic/tenants.js";
import {
  cleanupKeycloak,
  createOrg,
  createUser,
  personFor,
  realmAdmin,
  sessionCookie,
  stackOidc,
} from "../support/sessions.js";

export const BASE = process.env["MAPS_BASE_URL"] ?? "https://nginx";
const ORIGIN = process.env["PUBLIC_ORIGIN"] ?? "";

const FIXTURES = fileURLToPath(
  new URL("../../../../packages/shared/fixtures/maps/", import.meta.url),
);
export const fixture = (path: string): Buffer => readFileSync(`${FIXTURES}${path}`);

export interface Stack {
  superuser: pg.Client;
  platform: pg.Client;
  db: Db;
  admin: KeycloakAdmin;
  oidc: Oidc;
  close(): Promise<void>;
}

export async function stack(): Promise<Stack> {
  const superuser = await connect("postgres");
  const platform = await connect("humanagi_platform");
  const db = createDb(dbConfig("humanagi_api"), { max: 4 });
  const admin = realmAdmin();
  return {
    superuser,
    platform,
    db,
    admin,
    oidc: stackOidc(),
    async close() {
      await cleanupKeycloak(admin);
      await db.close();
      await platform.end();
      await superuser.end();
    },
  };
}

export interface Tenant {
  tenantId: string;
  sites: [string, string];
  /** A site manager of both sites, signed in. */
  cookie: string;
  /** F-15a: that site manager's person, and the tenant's Keycloak organization. */
  personId: string;
  orgId: string;
}

/** A fresh tenant with two sites and a signed-in site manager of both. */
export async function tenant(s: Stack): Promise<Tenant> {
  const org = await createOrg(s.admin);
  const tenantId = await seedTenant(s.platform, `Maps ${org.alias}`, org.orgId);
  const ctx = { tenantId, requestId: `test-${randomUUID()}`, actor: { kind: "system" as const } };
  const sites = await s.db.tx<[string, string]>(
    ctx,
    async (q) => [await seedSite(q, tenantId, "Site 1"), await seedSite(q, tenantId, "Site 2")],
    SEED,
  );
  const user = await createUser(s.admin, org.orgId);
  const personId = await personFor(s.db, user, s.oidc);
  await s.db.tx(
    { ...ctx, requestId: `test-${randomUUID()}` },
    async (q) => {
      await seedMembership(q, tenantId, personId);
      for (const site of sites) await seedGrant(q, tenantId, personId, "site_manager", site);
    },
    SEED,
  );
  const cookie = await sessionCookie(
    { db: s.db, oidc: s.oidc, superuser: s.superuser },
    user,
    "auto",
  );
  return { tenantId, sites, cookie, personId, orgId: org.orgId };
}

/** F-15a: a signed-in viewer of the tenant's first site, as another console session of the tenant. */
export async function viewerOf(s: Stack, t: Tenant): Promise<Tenant> {
  const user = await createUser(s.admin, t.orgId);
  const personId = await personFor(s.db, user, s.oidc);
  await s.db.tx(
    { tenantId: t.tenantId, requestId: `test-${randomUUID()}`, actor: { kind: "system" as const } },
    async (q) => {
      await seedMembership(q, t.tenantId, personId);
      await seedGrant(q, t.tenantId, personId, "viewer", t.sites[0]);
    },
    SEED,
  );
  const cookie = await sessionCookie(
    { db: s.db, oidc: s.oidc, superuser: s.superuser },
    user,
    "auto",
  );
  return { ...t, cookie, personId };
}

export interface Answer<T = unknown> {
  status: number;
  body: T;
}

/** A console request through Nginx: the session cookie and the same-origin headers. */
export async function call<T = Record<string, unknown>>(
  t: Tenant,
  method: string,
  path: string,
  body?: unknown,
): Promise<Answer<T>> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      cookie: `__Host-hf_session=${t.cookie}`,
      // The console names the session's authority on every call (F-04).
      "x-hf-context": `tenant:${t.tenantId}`,
      "sec-fetch-site": "same-origin",
      ...(ORIGIN === "" ? {} : { origin: ORIGIN }),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // not JSON (an Nginx error page)
  }
  return { status: res.status, body: parsed as T };
}

export interface Upload {
  url: string;
  method: "PUT";
  headers: Record<string, string>;
}

export interface Created {
  importId: string;
  state: string;
  upload: Upload | null;
  warnings: { code: string }[];
}

/** The body of POST …/map-imports for a cloud and a graph file. */
export function importBody(
  cloud: Buffer,
  graph: Buffer,
  names = { pcd: "cloud.pcd", graph: "graph.json" },
) {
  const header = readPcdHeader(cloud);
  if (!header.ok) throw new Error(`fixture header refused: ${header.reason}`);
  return {
    pcd: {
      fileName: names.pcd,
      size: cloud.length,
      sha256: createHash("sha256").update(cloud).digest("hex"),
      points: header.header.points,
    },
    graph: { fileName: names.graph, fileBase64: graph.toString("base64") },
  };
}

/** PUTs `bytes` with the signed link, through Nginx. */
export async function upload(link: Upload, bytes: Buffer): Promise<number> {
  const headers = Object.fromEntries(
    Object.entries(link.headers).filter(([k]) => k.toLowerCase() !== "content-length"),
  );
  const res = await fetch(`${BASE}${link.url}`, { method: "PUT", headers, body: bytes });
  await res.arrayBuffer();
  return res.status;
}

export interface ImportState {
  importId: string;
  state: string;
  failureReason: string | null;
  failureDetail: unknown;
  versionNumber: number | null;
}

/** Polls the import until it has ended (committed, failed, …), up to `timeoutMs`. */
export async function ended(
  t: Tenant,
  site: string,
  importId: string,
  timeoutMs = 90_000,
): Promise<ImportState> {
  const started = Date.now();
  for (;;) {
    const res = await call<ImportState>(t, "GET", `/v1/sites/${site}/map-imports/${importId}`);
    if (res.status !== 200) throw new Error(`import read answered ${res.status}`);
    if (res.body.state !== "awaiting_upload" && res.body.state !== "verifying") return res.body;
    if (Date.now() - started > timeoutMs) {
      throw new Error(`import ${importId} still ${res.body.state} after ${timeoutMs} ms`);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

/** Imports a cloud and a graph at a site through the whole flow; returns the ended import. */
export async function importMap(
  t: Tenant,
  site: string,
  cloud: Buffer,
  graph: Buffer,
  put: Buffer = cloud,
  names?: { pcd: string; graph: string },
) {
  const created = await call<Created>(
    t,
    "POST",
    `/v1/sites/${site}/map-imports`,
    importBody(cloud, graph, names),
  );
  if (created.status !== 201) {
    throw new Error(`import answered ${created.status}: ${JSON.stringify(created.body)}`);
  }
  if (created.body.upload !== null) {
    const status = await upload(created.body.upload, put);
    if (status !== 200) throw new Error(`upload answered ${status}`);
  }
  const reported = await call(
    t,
    "POST",
    `/v1/sites/${site}/map-imports/${created.body.importId}/uploaded`,
  );
  if (reported.status !== 200) throw new Error(`uploaded answered ${reported.status}`);
  return { created: created.body, result: await ended(t, site, created.body.importId) };
}

export interface Version {
  number: number;
  mapId: string;
  grid: {
    state: string;
    url: string | null;
    width: number | null;
    warnings: { code: string }[];
  } | null;
  nodeCount: number;
  edgeCount: number;
}

/** Polls a version until its grid is ready or failed. */
export async function gridDone(
  t: Tenant,
  site: string,
  number: number,
  timeoutMs = 90_000,
): Promise<Version> {
  const started = Date.now();
  for (;;) {
    const res = await call<Version>(t, "GET", `/v1/sites/${site}/map-versions/${number}`);
    if (res.status !== 200) throw new Error(`version read answered ${res.status}`);
    if (res.body.grid !== null && res.body.grid.state !== "pending") return res.body;
    if (Date.now() - started > timeoutMs)
      throw new Error(`grid of version ${number} still pending`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

/** Fetches a signed download link through Nginx: its bytes and its Content-Disposition. */
export async function download(
  url: string,
): Promise<{ status: number; bytes: Buffer; disposition: string | null }> {
  const res = await fetch(`${BASE}${url}`);
  return {
    status: res.status,
    bytes: Buffer.from(await res.arrayBuffer()),
    disposition: res.headers.get("content-disposition"),
  };
}

/** F-17a: another signed-in person of the tenant with `role` at its first site. */
async function memberOf(
  s: Stack,
  t: Tenant,
  role: "operator" | "tenant_admin" | "site_manager",
): Promise<Tenant> {
  const user = await createUser(s.admin, t.orgId);
  const personId = await personFor(s.db, user, s.oidc);
  await s.db.tx(
    { tenantId: t.tenantId, requestId: `test-${randomUUID()}`, actor: { kind: "system" as const } },
    async (q) => {
      await seedMembership(q, t.tenantId, personId);
      await seedGrant(q, t.tenantId, personId, role, role === "tenant_admin" ? null : t.sites[0]);
    },
    SEED,
  );
  const cookie = await sessionCookie(
    { db: s.db, oidc: s.oidc, superuser: s.superuser },
    user,
    "auto",
  );
  return { ...t, cookie, personId };
}

export const operatorOf = (s: Stack, t: Tenant) => memberOf(s, t, "operator");
export const tenantAdminOf = (s: Stack, t: Tenant) => memberOf(s, t, "tenant_admin");
export const siteManagerOf = (s: Stack, t: Tenant) => memberOf(s, t, "site_manager");
