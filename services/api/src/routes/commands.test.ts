// Synthetic test data: not real people, tenants, sites or robots (CLAUDE.md §5.2).
/**
 * The command routes over the in-memory database (F-08 §7): the capability,
 * the verb rules, the one queueing transaction (audit requested row, then the
 * command row with that row's number), idempotent repeats, and the v1 Command
 * stored for robot-link. The same routes against PostgreSQL are in
 * test/db/commands.int.test.ts.
 */
import { createHash } from "node:crypto";
import { Writable } from "node:stream";
import { Command } from "@humanagi/proto";
import { createLogger } from "@humanagi/shared";
import { MemoryLiveBus, type LiveEvent } from "@humanagi/shared/live";
import { encodeLiveEvent } from "@humanagi/shared/live/schema";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildServer } from "../server.js";
import { PROBLEM_TYPES } from "../plugins/problem.js";
import { FakeDb, fakeTenantSession, TEST_AUTH } from "../testing/fakes.js";
import { canonicalJson } from "./commands.js";

const SITE = "5a1e0c4b-7d2a-4f3e-8b6c-1a2b3c4d5e01";
const ROBOT = "0b000000-0000-4000-8000-000000000001";
const RUN = "3f000000-0000-4000-8000-000000000001";
const CMD = "c0000000-0000-4000-8000-000000000001";
const URL = `/v1/sites/${SITE}/robots/${ROBOT}/commands`;
const NOW = new Date("2026-12-17T10:00:00Z");

let app: FastifyInstance;
let bus: MemoryLiveBus;
let db: FakeDb;
let tenantId: string;
let sql: { text: string; params: unknown[] }[];
let storedRow: Record<string, unknown> | undefined;

beforeEach(async () => {
  db = new FakeDb();
  db.audits = [];
  sql = [];
  storedRow = undefined;
  db.onQuery = (text, params) => {
    if (text.includes("app.current_grants()")) return undefined;
    sql.push({ text, params });
    if (text.includes("FROM app.commands WHERE id")) return storedRow ? [storedRow] : [];
    if (text.includes("FROM app.robots")) return [{ id: ROBOT }];
    return [];
  };
  tenantId = db.addTenant("Tenant (synthetic)").tenantId;
  bus = new MemoryLiveBus(encodeLiveEvent);
  app = await buildServer({
    config: { nodeEnv: "production", auth: TEST_AUTH },
    db,
    live: { bus },
    logger: createLogger("api", new Writable({ write: (_c, _e, cb) => cb() })),
    now: () => NOW,
  });
  await app.ready();
});

afterEach(async () => {
  await app.close();
});

const session = (role: "operator" | "viewer" | "tenant_admin") =>
  fakeTenantSession(db, { tenantId, grants: [{ role, siteId: SITE }], now: NOW });

const post = (body: object, role: "operator" | "viewer" | "tenant_admin" = "operator") =>
  app.inject({ method: "POST", url: URL, headers: session(role).headers, payload: body });

const inserted = () => sql.find((q) => q.text.includes("INSERT INTO app.commands"));

describe("POST commands", () => {
  it("queues a stop request: the audit requested row, then the command row with its number", async () => {
    const res = await post({
      commandId: CMD,
      verb: "stop_request",
      stopRequest: { reason: "Operator request" },
    });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({
      commandId: CMD,
      robotId: ROBOT,
      verb: "stop_request",
      state: "queued",
      ttlMs: 10_000,
    });
    expect(db.audits).toEqual([
      expect.objectContaining({
        action: "robots.command.issued",
        stage: "requested",
        target: { kind: "robot", id: ROBOT },
        details: { command_id: CMD, verb: "stop_request", ttl_ms: 10_000 },
      }),
    ]);
    const insert = inserted();
    expect(insert?.params[0]).toBe(CMD);
    expect(insert?.params[8]).toBe("1"); // requested_seq, from q.afterAudit
    const command = Command.decode(insert?.params[3] as Buffer);
    expect(command.commandId).toBe(CMD);
    expect(command.ttlMs).toBe(10_000);
    expect(command.stopRequest?.reason).toBe("Operator request");
  });

  it("records the confirming person in a reset (rule 7)", async () => {
    const s = session("operator");
    const res = await app.inject({
      method: "POST",
      url: URL,
      headers: s.headers,
      payload: {
        commandId: CMD,
        verb: "reset",
        revision: "e-1",
        reset: { areaConfirmedSafe: true },
      },
    });
    expect(res.statusCode).toBe(202);
    const command = Command.decode(inserted()?.params[3] as Buffer);
    expect(command.revision).toBe("e-1");
    expect(command.reset?.confirmedByPersonId).toBe(s.personId);
    expect(command.reset?.confirmedAt).toEqual(NOW);
  });

  it("copies the named error's reason and time from presence into the reset's audit details (F-10 §6)", async () => {
    const since = new Date("2026-12-17T09:58:00Z");
    let presence: Record<string, unknown> = {
      error_id: "e-1",
      error_reason: "stop_request",
      error_since: since,
    };
    const base = db.onQuery;
    db.onQuery = (text, params) =>
      text.includes("FROM app.robot_presence") ? [presence] : base?.(text, params);
    const reset = (commandId: string) =>
      post({ commandId, verb: "reset", revision: "e-1", reset: { areaConfirmedSafe: true } });
    expect((await reset(CMD)).statusCode).toBe(202);
    expect(db.audits?.[0]?.details).toEqual({
      command_id: CMD,
      verb: "reset",
      ttl_ms: 10_000,
      error_reason: "stop_request",
      error_since: since.toISOString(),
    });
    // The robot now holds a different error: nothing is copied (the robot will refuse it).
    presence = { error_id: "e-2", error_reason: "other", error_since: since };
    const other = "c0000000-0000-4000-8000-000000000002";
    expect((await reset(other)).statusCode).toBe(202);
    expect(db.audits?.[1]?.details).toEqual({ command_id: other, verb: "reset", ttl_ms: 10_000 });
  });

  it("gives a dispatch 30 s by default", async () => {
    const res = await post({
      commandId: CMD,
      verb: "dispatch",
      revision: "a".repeat(64),
      dispatch: { missionName: "inspection-a.json", runId: RUN },
    });
    expect(res.statusCode).toBe(202);
    expect(res.json<{ ttlMs: number }>().ttlMs).toBe(30_000);
  });

  it("is refused without robots.command", async () => {
    const res = await post({ commandId: CMD, verb: "stop_request" }, "viewer");
    expect(res.statusCode).toBe(403);
    expect(inserted()).toBeUndefined();
  });

  it.each([
    ["a reset without the area confirmed", { verb: "reset", revision: "e-1" }],
    ["a stop request with a revision", { verb: "stop_request", revision: "x" }],
    ["a pause whose revision is not a run ID", { verb: "pause", revision: "not-a-run" }],
    ["an end mission without a revision", { verb: "end_mission" }],
    [
      "a dispatch whose revision is not a SHA-256",
      { verb: "dispatch", revision: "abc", dispatch: { missionName: "m", runId: RUN } },
    ],
    ["parameters of another verb", { verb: "pause", revision: RUN, stopRequest: { reason: "x" } }],
  ])("refuses %s", async (_name, body) => {
    const res = await post({ commandId: CMD, ...body });
    expect(res.statusCode).toBe(400);
    expect(inserted()).toBeUndefined();
  });

  it("answers a repeat of the same request with the stored command, and another request with 409", async () => {
    const body = { commandId: CMD, verb: "end_mission", revision: RUN };
    const hash = createHash("sha256")
      .update(
        canonicalJson({
          robotId: ROBOT,
          verb: "end_mission",
          ttlMs: 10_000,
          revision: RUN,
          params: {},
        }),
      )
      .digest();
    storedRow = {
      id: CMD,
      robot_id: ROBOT,
      verb: "end_mission",
      state: "accepted",
      revision: RUN,
      ttl_ms: 10_000,
      issued_at: NOW,
      expires_at: new Date(NOW.getTime() + 10_000),
      reject_reason: null,
      mission_result: null,
      answered_at: NOW,
      request_hash: hash,
      created_at: NOW,
    };
    const repeat = await post(body);
    expect(repeat.statusCode).toBe(200);
    expect(repeat.json<{ state: string }>().state).toBe("accepted");
    expect(inserted()).toBeUndefined();
    const other = await post({ ...body, ttlMs: 5_000 });
    expect(other.statusCode).toBe(409);
  });
});

describe("POST commands, failures", () => {
  it("answers 404 for a robot that is not in the site, storing nothing", async () => {
    db.onQuery = (text, params) => {
      if (text.includes("app.current_grants()")) return undefined;
      sql.push({ text, params });
      if (text.includes("FROM app.robots")) return []; // not in this site, or retired
      return [];
    };
    const res = await post({ commandId: CMD, verb: "stop_request" });
    expect(res.statusCode).toBe(404);
    expect(inserted()).toBeUndefined();
  });

  it("answers 503 command-not-queued when the transaction fails, with nothing published", async () => {
    const events: LiveEvent[] = [];
    bus.subscribe(
      (e) => events.push(e),
      () => undefined,
    );
    db.onQuery = (text, params) => {
      if (text.includes("app.current_grants()")) return undefined;
      sql.push({ text, params });
      if (text.includes("INSERT INTO app.commands"))
        throw Object.assign(new Error("could not serialize access"), { code: "40001" });
      if (text.includes("FROM app.robots")) return [{ id: ROBOT }];
      return [];
    };
    const res = await post({ commandId: CMD, verb: "stop_request" });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ type: PROBLEM_TYPES["command-not-queued"].type });
    await new Promise((r) => setTimeout(r, 10));
    expect(events).toEqual([]);
  });
});

describe("the rate limit", () => {
  it("allows 30 requests a minute per console session, counted per session", async () => {
    const a = session("operator").headers;
    const b = session("operator").headers;
    const send = (headers: Record<string, string>) =>
      app.inject({ method: "POST", url: URL, headers, payload: { verb: "stop_request" } });
    for (let i = 0; i < 30; i++) expect((await send(a)).statusCode).toBe(400);
    expect((await send(a)).statusCode).toBe(429);
    // Another session at the same address has its own budget.
    expect((await send(b)).statusCode).toBe(400);
  });
});

describe("canonicalJson", () => {
  it("sorts keys at every level and drops undefined", () => {
    expect(canonicalJson({ b: 1, a: { d: true, c: "x" }, e: undefined })).toBe(
      '{"a":{"c":"x","d":true},"b":1}',
    );
  });
});
