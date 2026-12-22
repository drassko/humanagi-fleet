import { describe, expect, it } from "vitest";
import type { Query } from "./audited-tx.js";
import { enqueue, MAX_JOB_DATA_BYTES } from "./jobs.js";

function fakeQuery(result: { id: string | null }[]) {
  const calls: { sql: string; params: unknown[] | undefined }[] = [];
  const q = {
    query: (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      return Promise.resolve(result);
    },
  } as unknown as Query;
  return { q, calls };
}

describe("enqueue", () => {
  it("calls app.job_enqueue with the queue, the data and the options", async () => {
    const { q, calls } = fakeQuery([{ id: "11111111-1111-4111-8111-111111111111" }]);
    const id = await enqueue(q, "test.echo", { n: 1 }, { uniqueKey: "k", expireInSeconds: 1800 });
    expect(id).toBe("11111111-1111-4111-8111-111111111111");
    expect(calls).toEqual([
      {
        sql: "SELECT app.job_enqueue($1, $2::jsonb, $3::jsonb) AS id",
        params: ["test.echo", '{"n":1}', '{"uniqueKey":"k","expireInSeconds":1800}'],
      },
    ]);
  });

  it("sends no options when none are given, and returns null for a duplicate", async () => {
    const { q, calls } = fakeQuery([{ id: null }]);
    expect(await enqueue(q, "test.fail", {})).toBeNull();
    expect(calls[0]?.params).toEqual(["test.fail", "{}", "{}"]);
  });

  it.each([
    [{ uniqueKey: "" }, "uniqueKey"],
    [{ uniqueKey: "x".repeat(201) }, "uniqueKey"],
    [{ expireInSeconds: 59 }, "expireInSeconds"],
    [{ expireInSeconds: 604_801 }, "expireInSeconds"],
    [{ expireInSeconds: 90.5 }, "expireInSeconds"],
  ])("refuses %j before any query", async (options, word) => {
    const { q, calls } = fakeQuery([]);
    await expect(enqueue(q, "test.echo", {}, options)).rejects.toThrow(RangeError);
    await expect(enqueue(q, "test.echo", {}, options)).rejects.toThrow(word);
    expect(calls).toHaveLength(0);
  });

  it("refuses data larger than the payload limit", async () => {
    const { q, calls } = fakeQuery([]);
    const data = { blob: "x".repeat(MAX_JOB_DATA_BYTES) };
    await expect(enqueue(q, "test.echo", data)).rejects.toThrow(RangeError);
    expect(calls).toHaveLength(0);
  });
});
