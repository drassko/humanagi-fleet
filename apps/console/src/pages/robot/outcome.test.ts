// Synthetic test data (CLAUDE.md §5.2).
import { describe, expect, it } from "vitest";
import { failureOf, sendFailureText, serverOutcome } from "./outcome";

const cmd = (
  state: "queued" | "accepted" | "rejected" | "completed" | "expired",
  rejectReason: string | null = null,
) => ({
  state,
  rejectReason,
  expiresAt: "2026-12-18T10:00:30.000Z",
});
const ctx = (online = true) => ({ online, errorReasonText: "Position lost", time: () => "10:00" });

describe("the server-state table (F-10 Technical Plan §5)", () => {
  it("queued, online and offline", () => {
    expect(serverOutcome("stop_request", cmd("queued"), "Q-07", ctx()).text).toBe(
      "Sent · waiting for Q-07",
    );
    expect(serverOutcome("stop_request", cmd("queued"), "Q-07", ctx(false)).text).toBe(
      "Waiting for Q-07 · expires 10:00",
    );
  });

  it("accepted and completed", () => {
    expect(serverOutcome("end_mission", cmd("accepted"), "Q-07", ctx()).text).toBe(
      "Accepted by Q-07",
    );
    expect(serverOutcome("end_mission", cmd("completed"), "Q-07", ctx()).text).toBe("Done");
    expect(serverOutcome("reset", cmd("completed"), "Q-07", ctx()).text).toBe("Done");
    expect(serverOutcome("stop_request", cmd("completed"), "Q-07", ctx()).text).toBe(
      "Stopped · Q-07 holds an error until someone resets it",
    );
  });

  it("rejected with the reason; a reset of another error names the new one", () => {
    expect(
      serverOutcome("end_mission", cmd("rejected", "not_allowed_in_state"), "Q-07", ctx()).text,
    ).toBe("Q-07 refused: not allowed in its current state");
    expect(serverOutcome("reset", cmd("rejected", "revision_mismatch"), "Q-07", ctx()).text).toBe(
      "A different error is now latched: Position lost",
    );
  });

  it("expired; a stop offers a new one", () => {
    expect(serverOutcome("reset", cmd("expired"), "Q-07", ctx())).toEqual({
      text: "Not confirmed: Q-07 did not receive the reset",
    });
    expect(serverOutcome("stop_request", cmd("expired"), "Q-07", ctx())).toEqual({
      text: "Not confirmed: Q-07 did not receive the stop",
      sendNewStop: true,
    });
  });
});

describe("the sending tab's banner", () => {
  it("503 not sent with Retry; 429 wait; a refusal; a network error unsure with Retry", () => {
    expect(failureOf({ status: 503 })).toBe("not-sent");
    expect(failureOf({ status: 429 })).toBe("rate-limited");
    expect(failureOf({ status: 404 })).toBe("refused");
    expect(failureOf(new TypeError("Failed to fetch"))).toBe("unsure");
    expect(sendFailureText("stop_request", "not-sent")).toEqual({
      title: "Stop request not sent",
      retry: true,
    });
    expect(sendFailureText("end_mission", "rate-limited")).toEqual({
      title: "Too many commands from this session. Wait a minute.",
      retry: false,
    });
    expect(sendFailureText("reset", "unsure")).toEqual({
      title: "Not sure the request arrived",
      retry: true,
    });
  });
});
