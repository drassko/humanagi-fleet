/**
 * The lease part of a leased draft (F-15a §3, F-17a TP §4; plan item 2), shared by
 * the map editor and the route planner: the draft is saved every 2 s while it has
 * unsaved changes and the lease is renewed every 30 s, both only while the page is
 * editing; a save problem either reloads the draft (a stale revision) or turns the
 * page read-only (a take-over, a lapsed lease, a closed draft).
 */
import { useEffect } from "react";
import { ApiError } from "../pages/people-api";

export const SAVE_MS = 2000;
export const RENEW_MS = 30_000;

/** The problem types that turn the page read-only, besides the draft's own closed type. */
const READ_ONLY = ["draft-taken-over", "lease-required"];

/** What a save or renewal problem means for the page. */
export function leaseProblem(err: unknown, closedType: string): "reload" | "readonly" | "other" {
  const type = err instanceof ApiError ? err.type : "";
  if (type === "draft-revision-stale") return "reload";
  if (READ_ONLY.includes(type) || type === closedType) return "readonly";
  return "other";
}

export interface LeaseTimers {
  /** True while the page holds the draft and may edit it. */
  editing: boolean;
  /** Saves if there are unsaved changes; called every SAVE_MS. */
  save: () => void;
  /** Renews the lease; a rejection turns the page read-only through `onLost`. */
  renew: () => Promise<unknown>;
  onLost: (err: unknown) => void;
}

/** Runs the save and renewal timers while `editing` is true. */
export function useLeaseTimers({ editing, save, renew, onLost }: LeaseTimers): void {
  useEffect(() => {
    if (!editing) return;
    const timer = setInterval(save, SAVE_MS);
    return () => clearInterval(timer);
  }, [editing, save]);

  useEffect(() => {
    if (!editing) return;
    const timer = setInterval(() => {
      renew().catch((err: unknown) => onLost(err));
    }, RENEW_MS);
    return () => clearInterval(timer);
  }, [editing, renew, onLost]);
}
