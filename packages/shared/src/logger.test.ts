import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  correlationId,
  createLogger,
  isSecretKey,
  REDACTED,
  withContext,
  withExactRedaction,
} from "./logger.js";

function capture() {
  const lines: Record<string, unknown>[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _enc, cb) {
      lines.push(JSON.parse(chunk.toString()) as Record<string, unknown>);
      cb();
    },
  });
  return { lines, stream };
}

describe("createLogger", () => {
  it("writes one JSON object per line with the shared field names", () => {
    const { lines, stream } = capture();
    createLogger("api", stream).info({ tenant_id: "t1", robot_id: "r1" }, "hello");
    expect(lines[0]).toMatchObject({
      service: "api",
      level: "info",
      message: "hello",
      tenant_id: "t1",
      robot_id: "r1",
    });
    expect(typeof lines[0]?.time).toBe("string");
  });

  it("redacts secrets at any depth, in any case, in arrays and in compound key names", () => {
    const { lines, stream } = capture();
    createLogger("api", stream).info({
      password: "p1",
      body: { token: "t1", inner: { secret: "s1" } },
      job: { payload: { creds: { password: "p3" } } },
      headers: { Authorization: "Bearer x", "X-Api-Key": "k1", Cookie: "c1" },
      req: { headers: { authorization: "Bearer y", cookie: "c2" } },
      items: [{ access_token: "a1" }, [{ client_secret: "cs1" }]],
      apiKey: "k2",
      count: 3,
    });
    const line = JSON.stringify(lines[0]);
    for (const value of [
      "p1",
      "t1",
      "s1",
      "p3",
      "Bearer x",
      "k1",
      "c1",
      "Bearer y",
      "c2",
      "a1",
      "cs1",
      "k2",
    ]) {
      expect(line).not.toContain(value);
    }
    expect(lines[0]).toMatchObject({ count: 3 });
  });

  it("redacts secrets in child-logger bindings", () => {
    const { lines, stream } = capture();
    const child = createLogger("api", stream).child({ session_token: "st1", tenant_id: "t1" });
    child.info("x");
    child.child({ robot_id: "r1", db: { Password: "gp1" } }).info("y");
    expect(JSON.stringify(lines)).not.toMatch(/st1|gp1/);
    expect(lines[0]).toMatchObject({ tenant_id: "t1" });
    expect(lines[1]).toMatchObject({ tenant_id: "t1", robot_id: "r1" });
  });

  it("flattens Error objects and survives circular objects", () => {
    const { lines, stream } = capture();
    const loop: Record<string, unknown> = { name: "loop" };
    loop.self = loop;
    createLogger("api", stream).error({ err: new Error("boom"), loop }, "failed");
    expect(lines[0]).toMatchObject({ err: { message: "boom" }, loop: { self: "[circular]" } });
  });
});

describe("redact for errors, class instances and setBindings", () => {
  it("redacts secrets inside Error objects and their cause", () => {
    const { lines, stream } = capture();
    const err = Object.assign(new Error("request failed"), {
      config: { headers: { Authorization: "Bearer e1" } },
      cause: Object.assign(new Error("inner"), { options: { headers: { "x-api-key": "e2" } } }),
    });
    createLogger("api", stream).error({ err }, "failed");
    expect(JSON.stringify(lines[0])).not.toMatch(/e1|e2/);
    expect(lines[0]).toMatchObject({
      err: { type: "Error", message: "request failed", cause: { message: "inner" } },
    });
  });

  it("redacts fields of class instances and keeps Dates", () => {
    class Creds {
      constructor(
        public user: string,
        public password: string,
      ) {}
    }
    const { lines, stream } = capture();
    const when = new Date("2026-12-12T00:00:00Z");
    createLogger("api", stream).info({ creds: new Creds("u1", "cp1"), when });
    expect(JSON.stringify(lines[0])).not.toContain("cp1");
    expect(lines[0]).toMatchObject({ creds: { user: "u1" }, when: "2026-12-12T00:00:00.000Z" });
  });

  it("redacts secrets passed to setBindings", () => {
    const { lines, stream } = capture();
    const log = createLogger("api", stream);
    log.setBindings({ refresh_token: "sb1", tenant_id: "t1" });
    log.info("x");
    expect(JSON.stringify(lines[0])).not.toContain("sb1");
    expect(lines[0]).toMatchObject({ tenant_id: "t1" });
  });
});

describe("isSecretKey", () => {
  it("matches fragments case-insensitively and leaves ordinary keys alone", () => {
    for (const k of ["Authorization", "refresh_token", "x-api-key", "DB_PASSWORD", "apikey"]) {
      expect(isSecretKey(k)).toBe(true);
    }
    for (const k of ["tenant_id", "correlation_id", "message", "robot_id"]) {
      expect(isSecretKey(k)).toBe(false);
    }
  });
});

describe("correlation IDs", () => {
  it("keeps an incoming ID and creates one when missing", () => {
    expect(correlationId("abc")).toBe("abc");
    expect(correlationId(undefined)).toMatch(/^[0-9a-f-]{36}$/);
    expect(correlationId("  ")).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("keeps only IDs of 1–64 characters of [A-Za-z0-9-]", () => {
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    expect(correlationId("Req-123-abc")).toBe("Req-123-abc");
    expect(correlationId("a".repeat(64))).toBe("a".repeat(64));
    expect(correlationId("")).toMatch(uuid);
    expect(correlationId("a".repeat(65))).toMatch(uuid);
    expect(correlationId("id with spaces")).toMatch(uuid);
    expect(correlationId("id\nforged-log-line")).toMatch(uuid);
    expect(correlationId("id_underscore")).toMatch(uuid);
  });

  it("is carried by a child logger", () => {
    const { lines, stream } = capture();
    withContext(createLogger("api", stream), { correlation_id: "c-1", request_id: "q-1" }).info(
      "x",
    );
    expect(lines[0]).toMatchObject({ correlation_id: "c-1", request_id: "q-1" });
  });
});

describe("withExactRedaction (F-04, Technical Plan §12)", () => {
  it("redacts the named keys at any depth and leaves similar names alone", () => {
    const { lines, stream } = capture();
    const log = withExactRedaction(createLogger("api", stream), ["code", "state", "nonce"]);
    log.info(
      { code: "abc", body: { state: "s1", nonce: "n1" }, statusCode: 302, err_code: "E1" },
      "cb",
    );
    expect(lines[0]).toMatchObject({
      code: REDACTED,
      body: { state: REDACTED, nonce: REDACTED },
      statusCode: 302,
      err_code: "E1",
    });
  });

  it("leaves the root logger unchanged: state and code stay visible elsewhere", () => {
    const { lines, stream } = capture();
    createLogger("api", stream).info({ state: "ok", code: "55P03" }, "anchor");
    expect(lines[0]).toMatchObject({ state: "ok", code: "55P03" });
  });

  it("still applies the root list (secrets) after the exact keys", () => {
    const { lines, stream } = capture();
    withExactRedaction(createLogger("api", stream), ["code"]).warn({
      client_secret: "x",
      code: "y",
    });
    expect(lines[0]).toMatchObject({ client_secret: REDACTED, code: REDACTED });
  });
});
