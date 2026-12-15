/**
 * The invitation rate limit (F-31 decision 17, Technical Plan §4): one
 * in-memory counter per inviting person, shared by the two invitation routes
 * and the two reissue routes, checked after authentication. Per API process,
 * reset on restart. Over the limit, `take` throws RateLimitedError (429 with
 * Retry-After).
 */
import { RateLimitedError } from "../plugins/problem.js";

const HOUR_MS = 3_600_000;

export interface InvitationLimit {
  /** Counts one invitation or reissue for `personId`, or throws when over the limit. */
  take(personId: string): void;
}

export function createInvitationLimit(perHour: number, now: () => Date): InvitationLimit {
  const seen = new Map<string, number[]>();
  return {
    take(personId) {
      const t = now().getTime();
      const recent = (seen.get(personId) ?? []).filter((at) => at > t - HOUR_MS);
      if (recent.length >= perHour) {
        const oldest = recent[0] ?? t;
        seen.set(personId, recent);
        throw new RateLimitedError(Math.max(1, Math.ceil((oldest + HOUR_MS - t) / 1000)));
      }
      recent.push(t);
      seen.set(personId, recent);
    },
  };
}
