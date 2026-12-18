/**
 * The PostgreSQL channels `api`'s live bus listens on (F-10, Technical Plan §4;
 * ADR-0011 amendment from F-10): every channel except `hf_live_pose`, so no
 * `robot.pose` reaches a console until F-14 restores the channel with per-page
 * position subscriptions. `robot-link` keeps publishing poses.
 */
import { LIVE_CHANNELS } from "@humanagi/shared/live";

export const API_LIVE_CHANNELS: readonly string[] = Object.freeze(
  Object.values(LIVE_CHANNELS).filter((c) => c !== LIVE_CHANNELS.pose),
);
