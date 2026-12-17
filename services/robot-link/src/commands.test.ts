import { afterEach, describe, expect, it, vi } from "vitest";
import { AckState, Command, MissionResult, RejectReason, type CommandAck } from "@humanagi/proto";
import type { DueCommand, Query } from "@humanagi/db";
import { createLogger } from "@humanagi/shared";
import { AnswerBuffer } from "./answer-buffer.js";
import { CLOCK_RETRY_MS, CommandPath, EXPIRY_GRACE_MS } from "./commands.js";
import type { Connection } from "./connection.js";
import type { Move, QueuedCommand, Repo } from "./repo.js";
import { Stats } from "./stats.js";

// Synthetic IDs (fixture policy: no physics involved).
const T = "00000000-0000-4000-8000-0000000000a1";
const R = "00000000-0000-4000-8000-0000000000b1";
const S = "5e000000-0000-4000-8000-000000000001";
const C1 = "c0000000-0000-4000-8000-000000000001";
const C2 = "c0000000-0000-4000-8000-000000000002";
const NOW = Date.parse("2026-12-17T10:00:00Z");

const log = createLogger("t");
log.level = "silent";

function queued(id: string, expiresIn = 10_000): QueuedCommand {
  return {
    commandId: id,
    payload: Buffer.from(
      Command.encode(Command.fromPartial({ commandId: id, ttlMs: 10_000 })).finish(),
    ),
    expiresAt: new Date(NOW + expiresIn),
    correlationId: `req-${id}`,
  };
}

function fakeConn(over: Partial<Connection> = {}) {
  const sent: unknown[] = [];
  const conn = {
    id: "conn-1",
    ready: true,
    isOpen: true,
    identity: { tenantId: T, robotId: R },
    sentCommands: new Set<string>(),
    correlations: new Map<string, string>(),
    log,
    send: (b: unknown) => void sent.push(b),
    ...over,
  } as unknown as Connection;
  return { conn, sent };
}

/** Which moves fail, and how: true is an outage for every move. */
type Fail = boolean | ((m: Move) => Error | undefined);

/** A database outage as pg reports it (admin shutdown): retryable. */
const outage = () => Object.assign(new Error("terminating connection"), { code: "57P01" });

function setup(opts: { queue?: QueuedCommand[]; due?: DueCommand[]; failMove?: Fail } = {}) {
  const { conn, sent } = fakeConn();
  const moves: Move[] = [];
  const published: unknown[] = [];
  let failMove: Fail = opts.failMove ?? false;
  const queuedFn = vi.fn(() => Promise.resolve(opts.queue ?? []));
  const repo = {
    queued: queuedFn,
    move: vi.fn(async (m: Move, also?: (q: Query, x: never) => Promise<void>) => {
      const err = typeof failMove === "function" ? failMove(m) : failMove ? outage() : undefined;
      if (err) throw err;
      moves.push(m);
      await also?.({} as Query, {} as never);
      return { verb: "pause", correlationId: "x" };
    }),
  } as unknown as Repo;
  const stats = new Stats();
  const path = new CommandPath({
    repo,
    bus: { publish: vi.fn((e: unknown) => (published.push(e), Promise.resolve())) } as never,
    stats,
    log,
    connection: () => conn,
    siteOf: () => S,
    due: vi.fn(() => Promise.resolve(opts.due ?? [])),
    now: () => NOW,
    buffer: new AnswerBuffer(log),
  });
  return {
    path,
    conn,
    sent,
    moves,
    published,
    queuedFn,
    repo,
    stats,
    setFail: (v: Fail) => (failMove = v),
  };
}

const ack = (over: Partial<CommandAck>): CommandAck => ({
  commandId: C1,
  state: AckState.ACK_STATE_ACCEPTED,
  rejectReason: RejectReason.REJECT_REASON_UNSPECIFIED,
  detail: "",
  runId: "",
  ...over,
});

afterEach(() => vi.useRealTimers());

describe("CommandPath delivery", () => {
  it("sends each queued command once per stream", async () => {
    const t = setup({ queue: [queued(C1), queued(C2)] });
    await t.path.wake(T, R);
    await t.path.wake(T, R);
    expect(t.sent).toHaveLength(2);
    expect(t.conn.correlations.get(C1)).toBe(`req-${C1}`);
  });

  it("never sends a command at or after its expiry (rule 4)", async () => {
    const t = setup({ queue: [queued(C1, 0), queued(C2, -1)] });
    await t.path.wake(T, R);
    expect(t.sent).toHaveLength(0);
  });

  it("sends nothing to a stream that is not ready", async () => {
    const t = setup({ queue: [queued(C1)] });
    (t.conn as { ready: boolean }).ready = false;
    await t.path.wake(T, R);
    expect(t.queuedFn).not.toHaveBeenCalled();
  });

  it("serialises wake-ups per robot", async () => {
    const t = setup({ queue: [queued(C1)] });
    await Promise.all([t.path.wake(T, R), t.path.wake(T, R), t.path.wake(T, R)]);
    expect(t.sent).toHaveLength(1);
  });
});

describe("CommandPath answers", () => {
  it("maps accepted, rejected and completed to moves with the robot as actor", async () => {
    const t = setup();
    t.conn.correlations.set(C1, "req-1");
    await t.path.answer(t.conn, ack({}));
    await t.path.answer(
      t.conn,
      ack({
        state: AckState.ACK_STATE_REJECTED,
        rejectReason: RejectReason.REJECT_REASON_EXPIRED,
      }),
    );
    await t.path.answer(
      t.conn,
      ack({
        state: AckState.ACK_STATE_COMPLETED,
        missionResult: MissionResult.MISSION_RESULT_DONE,
      }),
    );
    expect(t.moves.map((m) => [m.to, m.rejectReason, m.missionResult])).toEqual([
      ["accepted", undefined, undefined],
      ["rejected", "expired", undefined],
      ["completed", undefined, "done"],
    ]);
    expect(t.moves.every((m) => m.answeredBy === R && m.requestId === "req-1")).toBe(true);
    expect(t.published).toHaveLength(3);
    expect(t.published[0]).toMatchObject({
      type: "robot.command.changed",
      siteId: S,
      commandId: C1,
    });
  });

  it("offers a command again 1 s after CLOCK_UNKNOWN, writing nothing", async () => {
    vi.useFakeTimers();
    const t = setup({ queue: [queued(C1)] });
    await t.path.wake(T, R);
    await t.path.answer(
      t.conn,
      ack({
        state: AckState.ACK_STATE_REJECTED,
        rejectReason: RejectReason.REJECT_REASON_CLOCK_UNKNOWN,
      }),
    );
    expect(t.moves).toHaveLength(0);
    expect(t.conn.sentCommands.has(C1)).toBe(false);
    await vi.advanceTimersByTimeAsync(CLOCK_RETRY_MS);
    expect(t.sent).toHaveLength(2);
    t.path.stop();
  });

  it("writes a robot's answers one at a time, in arrival order", async () => {
    const t = setup();
    const order: string[] = [];
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    let first = true;
    (t.repo as unknown as { move: (m: Move) => Promise<unknown> }).move = async (m: Move) => {
      if (first) {
        first = false;
        await gate; // the first write is slow
      }
      order.push(m.to);
      return { verb: "pause", correlationId: "x" };
    };
    const a = t.path.answer(t.conn, ack({}));
    const b = t.path.answer(t.conn, ack({ state: AckState.ACK_STATE_COMPLETED }));
    await Promise.resolve();
    expect(order).toEqual([]);
    release();
    await Promise.all([a, b]);
    expect(order).toEqual(["accepted", "completed"]);
  });

  it("records a reject reason it does not know as unspecified", async () => {
    const t = setup();
    await t.path.answer(
      t.conn,
      ack({ state: AckState.ACK_STATE_REJECTED, rejectReason: 99 as RejectReason }),
    );
    expect(t.moves[0]?.rejectReason).toBe("unspecified");
  });

  it.each([
    [
      "an unresolvable host",
      Object.assign(new Error("getaddrinfo ENOTFOUND postgres"), { code: "ENOTFOUND" }),
    ],
    [
      "a refused connection",
      Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
    ],
    ["a pool timeout", new Error("timeout exceeded when trying to connect")],
    ["a database starting up", Object.assign(new Error("starting up"), { code: "57P03" })],
  ])("buffers an answer when the database is unreachable: %s", async (_name, error) => {
    const t = setup({ failMove: () => error });
    await t.path.answer(t.conn, ack({}));
    expect(t.path.buffer.size).toBe(1);
    expect(t.stats.get("answers.refused")).toBe(0);
  });

  it("logs an answer the database refuses, without buffering it", async () => {
    const t = setup({
      failMove: () => Object.assign(new Error("check violation"), { code: "23514" }),
    });
    await t.path.answer(t.conn, ack({}));
    expect(t.path.buffer.size).toBe(0);
    expect(t.stats.get("answers.refused")).toBe(1);
  });

  it("drops a buffered answer refused on retry, so expiry goes on", async () => {
    const t = setup({
      failMove: true,
      due: [{ tenantId: T, robotId: R, commandId: C2, expiresAt: new Date(NOW - EXPIRY_GRACE_MS) }],
    });
    await t.path.answer(t.conn, ack({}));
    expect(t.path.buffer.size).toBe(1);
    // The database is back, but refuses the buffered answer for good.
    t.setFail((m) =>
      m.commandId === C1 ? Object.assign(new Error("denied"), { code: "42501" }) : undefined,
    );
    await t.path.sweep();
    expect(t.path.buffer.size).toBe(0);
    expect(t.stats.get("answers.refused")).toBe(1);
    expect(t.moves.map((m) => [m.commandId, m.to])).toEqual([[C2, "expired"]]);
  });

  it("ignores an answer in an unknown state", async () => {
    const t = setup();
    await t.path.answer(t.conn, ack({ state: AckState.ACK_STATE_UNSPECIFIED }));
    expect(t.moves).toHaveLength(0);
  });

  it("buffers answers during an outage and writes them before expiring anything", async () => {
    const t = setup({
      failMove: true,
      due: [{ tenantId: T, robotId: R, commandId: C2, expiresAt: new Date(NOW - EXPIRY_GRACE_MS) }],
    });
    await t.path.answer(t.conn, ack({}));
    expect(t.path.buffer.size).toBe(1);
    expect(t.stats.get("answers.buffered")).toBe(1);
    await t.path.sweep(); // still down: nothing expires
    expect(t.moves).toHaveLength(0);
    t.setFail(false);
    await t.path.sweep();
    expect(t.moves.map((m) => [m.commandId, m.to])).toEqual([
      [C1, "accepted"],
      [C2, "expired"],
    ]);
    expect(t.moves[1]?.answeredBy).toBeUndefined();
  });
});

describe("CommandPath sweep", () => {
  it("expires only 5 s past the expiry and wakes robots with live commands", async () => {
    const t = setup({
      queue: [queued(C1)],
      due: [
        { tenantId: T, robotId: R, commandId: C1, expiresAt: new Date(NOW + 1_000) },
        { tenantId: T, robotId: R, commandId: C2, expiresAt: new Date(NOW - 4_999) },
      ],
    });
    await t.path.sweep();
    expect(t.moves).toHaveLength(0);
    expect(t.sent).toHaveLength(1);
  });
});

describe("AnswerBuffer", () => {
  const move = (id: string): Move => ({
    tenantId: T,
    robotId: R,
    commandId: id,
    to: "accepted",
    requestId: "r",
  });

  it("drops the oldest on overflow and logs it as unrecorded", () => {
    const error = vi.fn();
    const b = new AnswerBuffer({ error }, 2);
    b.push(move("a"));
    b.push(move("b"));
    b.push(move("c"));
    expect(b.size).toBe(2);
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "audit.outcome.unrecorded",
        why: "overflow",
        command_id: "a",
      }),
      expect.any(String),
    );
  });

  it("flushes in order and stops at the first failure", async () => {
    const b = new AnswerBuffer({ error: vi.fn() });
    b.push(move("a"));
    b.push(move("b"));
    const seen: string[] = [];
    await expect(
      b.flush((m) => {
        seen.push(m.commandId);
        return m.commandId === "b" ? Promise.reject(new Error("down")) : Promise.resolve();
      }),
    ).rejects.toThrow("down");
    expect(seen).toEqual(["a", "b"]);
    expect(b.size).toBe(1);
  });

  it("logs everything left at stop", () => {
    const error = vi.fn();
    const b = new AnswerBuffer({ error });
    b.push(move("a"));
    b.drop();
    expect(b.size).toBe(0);
    expect(error).toHaveBeenCalledTimes(1);
  });
});
