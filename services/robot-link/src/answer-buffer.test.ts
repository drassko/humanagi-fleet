// The answer buffer (F-08 §7): answers kept in arrival order through a database
// outage, bounded, and logged as audit.outcome.unrecorded when lost.
import { describe, expect, it, vi } from "vitest";
import { AnswerBuffer } from "./answer-buffer.js";
import type { Move } from "./repo.js";

// Synthetic IDs (fixture policy: no physics involved).
const T = "00000000-0000-4000-8000-0000000000a1";
const R = "00000000-0000-4000-8000-0000000000b1";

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
