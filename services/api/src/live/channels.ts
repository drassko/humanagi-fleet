/**
 * The PostgreSQL channels `api`'s live bus listens on: every channel in
 * `LIVE_CHANNELS`. F-10 left out `hf_live_pose`; F-14a listens on it again,
 * because positions now go only to the sockets that asked for them (`hub.ts`;
 * ADR-0011, F-10 and F-14a amendments).
 */
import { LIVE_CHANNELS } from "@humanagi/shared/live";

export const API_LIVE_CHANNELS: readonly string[] = Object.freeze(Object.values(LIVE_CHANNELS));
