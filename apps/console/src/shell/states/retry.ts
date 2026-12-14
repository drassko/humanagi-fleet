/** Can't load retries every 10 s, ±20 % at random (F-02, Technical Plan §2). */
export function nextDelay(random: () => number = Math.random): number {
  return Math.round(10_000 * (0.8 + 0.4 * random()));
}
