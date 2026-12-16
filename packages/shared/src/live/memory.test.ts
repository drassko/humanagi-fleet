import { liveBusContract } from "./contract.js";
import type { LiveTx } from "./bus.js";
import { MemoryLiveBus } from "./memory.js";
import { encodeLiveEvent } from "./schema.js";

/** A fake transaction: runs its afterCommit callbacks on commit, drops them on rollback. */
async function fakeTx(fn: (tx: LiveTx) => Promise<void>, rollback = false): Promise<void> {
  const callbacks: (() => void)[] = [];
  await fn({ query: () => Promise.resolve([]), afterCommit: (cb) => callbacks.push(cb) });
  if (!rollback) for (const cb of callbacks) cb();
}

liveBusContract("memory", () => {
  const bus = new MemoryLiveBus(encodeLiveEvent);
  return Promise.resolve({
    bus,
    inTx: fakeTx,
    simulateGap: () => bus.simulateGap(),
    tenantId: "7e000000-0000-4000-8000-000000000001",
    close: () => bus.close(),
  });
});
