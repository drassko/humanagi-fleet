// Remembered final answers (R5): every command ID answered ACCEPTED,
// COMPLETED or REJECTED (except CLOCK_UNKNOWN), with its latest state, kept
// for the command's own ttl_ms plus 60 s, counted from boot.
import { AckState, RejectReason, type CommandAck } from "@humanagi/proto";

export const RETENTION_EXTRA_MS = 60_000;

interface Entry {
  ack: CommandAck;
  ttlMs: number;
  until: number;
}

export class CommandMemory {
  private entries = new Map<string, Entry>();

  constructor(private readonly now: () => number) {}

  /** Whether an answer is final, so remembered. */
  static isRemembered(ack: CommandAck): boolean {
    return !(
      ack.state === AckState.ACK_STATE_REJECTED &&
      ack.rejectReason === RejectReason.REJECT_REASON_CLOCK_UNKNOWN
    );
  }

  get(commandId: string): CommandAck | undefined {
    const entry = this.entries.get(commandId);
    if (!entry) return undefined;
    if (entry.until < this.now()) {
      this.entries.delete(commandId);
      return undefined;
    }
    return entry.ack;
  }

  /** Remembers a final answer, or replaces it with a later state (COMPLETED). */
  remember(ack: CommandAck, ttlMs: number): void {
    if (!ack.commandId || !CommandMemory.isRemembered(ack)) return;
    const existing = this.entries.get(ack.commandId);
    this.entries.set(ack.commandId, {
      ack,
      ttlMs,
      until: existing?.until ?? this.now() + ttlMs + RETENTION_EXTRA_MS,
    });
  }

  /** After a reboot every remembered ID is kept for a full period again. */
  rebooted(): void {
    for (const entry of this.entries.values())
      entry.until = this.now() + entry.ttlMs + RETENTION_EXTRA_MS;
  }

  get size(): number {
    return this.entries.size;
  }
}
