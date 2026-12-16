import { describe, expect, it } from "vitest";
import { AckState, RejectReason, type CommandAck } from "@humanagi/proto";
import { CommandMemory } from "./dedup.js";

const ack = (state: AckState, reason = RejectReason.REJECT_REASON_UNSPECIFIED): CommandAck => ({
  commandId: "c1",
  state,
  rejectReason: reason,
  detail: "",
  runId: "",
});

describe("CommandMemory", () => {
  it("answers a repeat from memory, with the latest state", () => {
    let t = 0;
    const memory = new CommandMemory(() => t);
    memory.remember(ack(AckState.ACK_STATE_ACCEPTED), 10_000);
    memory.remember(ack(AckState.ACK_STATE_COMPLETED), 10_000);
    t = 5_000;
    expect(memory.get("c1")?.state).toBe(AckState.ACK_STATE_COMPLETED);
  });

  it("never remembers CLOCK_UNKNOWN", () => {
    const memory = new CommandMemory(() => 0);
    memory.remember(
      ack(AckState.ACK_STATE_REJECTED, RejectReason.REJECT_REASON_CLOCK_UNKNOWN),
      10_000,
    );
    expect(memory.get("c1")).toBeUndefined();
  });

  it("remembers other rejections", () => {
    const memory = new CommandMemory(() => 0);
    memory.remember(ack(AckState.ACK_STATE_REJECTED, RejectReason.REJECT_REASON_EXPIRED), 10_000);
    expect(memory.get("c1")?.rejectReason).toBe(RejectReason.REJECT_REASON_EXPIRED);
  });

  it("keeps an answer for ttl_ms plus 60 s, counted again from a reboot", () => {
    let t = 0;
    const memory = new CommandMemory(() => t);
    memory.remember(ack(AckState.ACK_STATE_ACCEPTED), 10_000);
    t = 70_000;
    expect(memory.get("c1")).toBeDefined();
    t = 65_000;
    memory.rebooted();
    t = 135_000;
    expect(memory.get("c1")).toBeDefined();
    t = 135_001;
    expect(memory.get("c1")).toBeUndefined();
  });
});
