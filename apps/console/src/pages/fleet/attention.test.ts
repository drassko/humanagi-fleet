// Synthetic test data (CLAUDE.md §5.2).
import { describe, expect, it } from "vitest";
import { attentionOrder, needsAttention } from "./attention";

const r = (name: string, status: string, stopPrompt = false) =>
  ({ name, status, stopPrompt }) as Parameters<typeof needsAttention>[0];

describe("needs attention (F-10 Goal 1)", () => {
  it("is Error, Offline, or the send-a-new-stop prompt", () => {
    expect(needsAttention(r("a", "error"))).toBe(true);
    expect(needsAttention(r("a", "offline"))).toBe(true);
    expect(needsAttention(r("a", "inspecting", true))).toBe(true);
    for (const s of [
      "idle",
      "charging",
      "inspecting",
      "guiding",
      "navigating",
      "paused",
      "maintenance",
    ]) {
      expect(needsAttention(r("a", s))).toBe(false);
    }
  });

  it("orders Error and the prompt first, then Offline, then the rest, each by name", () => {
    const ordered = attentionOrder([
      r("Q-10", "idle"),
      r("Q-2", "offline"),
      r("Q-3", "inspecting", true),
      r("Q-1", "error"),
      r("Q-9", "charging"),
      r("Q-11", "offline"),
    ]);
    expect(ordered.map((x) => x.name)).toEqual(["Q-1", "Q-3", "Q-2", "Q-11", "Q-9", "Q-10"]);
  });
});
