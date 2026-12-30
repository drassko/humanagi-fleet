/**
 * The planner's legs in the browser (F-17b TP §10): every leg looked up or
 * received in a plan, keyed by (map version, from, via, to), for the page's
 * life. The robot model does not change a leg and the engine version cannot
 * change without a reload, so neither is in the key. Each edit has a
 * generation number: an answer for an older generation goes into the cache but
 * is never applied to the document, so a late lookup cannot overwrite an undo.
 */
import type { StoredLeg } from "@humanagi/shared/routes";

export const legKey = (version: number, from: number, via: readonly number[], to: number): string =>
  `${version}:${from}>${via.join(",")}>${to}`;

/** A 429 waits this long before the next try, up to `RETRIES` times (TP §10). */
export const RETRY_MS = { value: 5000 };
export const RETRIES = 3;

export class LegCache {
  private legs = new Map<string, StoredLeg | null>();
  private generation = 0;

  get(
    version: number,
    from: number,
    via: readonly number[],
    to: number,
  ): StoredLeg | null | undefined {
    return this.legs.get(legKey(version, from, via, to));
  }

  put(version: number, via: readonly number[], leg: StoredLeg): void {
    this.legs.set(legKey(version, leg.from, via, leg.to), leg);
  }

  /** An unreachable leg is remembered too (as null), so it is not looked up again. */
  putUnreachable(version: number, from: number, via: readonly number[], to: number): void {
    this.legs.set(legKey(version, from, via, to), null);
  }

  /** Starts a new edit; answers for older ones are cached but not applied. */
  next(): number {
    this.generation += 1;
    return this.generation;
  }

  current(gen: number): boolean {
    return gen === this.generation;
  }

  get size(): number {
    return this.legs.size;
  }
}
