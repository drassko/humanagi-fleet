import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isQueueName, QUEUE_NAME_PATTERN, QUEUE_NAMES } from "./queues.js";

const JSON_FILE = new URL("./queues.json", import.meta.url);
const generated = `${JSON.stringify(QUEUE_NAMES, null, 2)}\n`;

describe("queue names", () => {
  it("are unique and match the database's pattern", () => {
    expect(new Set(QUEUE_NAMES).size).toBe(QUEUE_NAMES.length);
    for (const q of QUEUE_NAMES) expect(q).toMatch(QUEUE_NAME_PATTERN);
    expect(QUEUE_NAME_PATTERN.test("test")).toBe(false);
    expect(QUEUE_NAME_PATTERN.test("Test.echo")).toBe(false);
  });

  it("isQueueName accepts only listed names", () => {
    expect(isQueueName("test.echo")).toBe(true);
    expect(isQueueName("dbtest.a")).toBe(false);
    expect(isQueueName(1)).toBe(false);
  });

  // The worker's contract test reads queues.json; regenerate with gen:queues.
  it("queues.json matches QUEUE_NAMES", () => {
    if (process.env["UPDATE_GENERATED"] === "1") writeFileSync(JSON_FILE, generated);
    expect(readFileSync(JSON_FILE, "utf8")).toBe(generated);
  });
});
