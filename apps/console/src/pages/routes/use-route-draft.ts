/**
 * A route's draft as the planner holds it (F-17a TP §4; plan item 19): opened
 * once (taking a free lease), renewed every 30 s and saved every 2 s while it
 * changed, through the shared lease timers. A stale revision reloads the draft;
 * a take-over, a lapsed lease or a published (closed) draft turns the page
 * read-only. Operators (no route id) get a local document only: no draft, no
 * route calls (TP §7).
 */
import { emptyRouteDraft, type RouteDraftDocument } from "@humanagi/shared/routes";
import { useCallback, useEffect, useRef, useState } from "react";
import { leaseProblem, useLeaseTimers } from "../../shell/use-leased-draft";
import { routesApi, type RouteDraftView } from "./routes-api";

export type RouteDraftStatus = "loading" | "editing" | "readonly" | "local" | "error";

export interface RouteDraftState {
  status: RouteDraftStatus;
  draft: RouteDraftView | null;
  doc: RouteDraftDocument;
  dirty: boolean;
  problem: unknown;
  /**
   * Bumped on every load, reload, take-over, stale-revision reload, publish and
   * discard (F-17b TP §10): the planner resets its undo history when it changes.
   */
  loadSeq: number;
}

export interface RouteDraftActions {
  setDoc(next: RouteDraftDocument): void;
  takeOver(): Promise<void>;
  reload(): Promise<void>;
  /** Saves now if there are unsaved changes (before validating or publishing). */
  flush(): Promise<void>;
  /** The current fencing number, for publish and discard. */
  fencing(): number | null;
}

export function useRouteDraft(
  siteId: string,
  routeId: string | null,
  personId: string,
): [RouteDraftState, RouteDraftActions] {
  const [state, setState] = useState<RouteDraftState>({
    status: routeId === null ? "local" : "loading",
    draft: null,
    doc: emptyRouteDraft(),
    dirty: false,
    problem: null,
    loadSeq: 0,
  });
  const draftRef = useRef<RouteDraftView | null>(null);
  const docRef = useRef<RouteDraftDocument>(emptyRouteDraft());
  const dirty = useRef(false);
  const saving = useRef(false);

  const adopt = useCallback(
    (draft: RouteDraftView) => {
      draftRef.current = draft;
      docRef.current = draft.document;
      dirty.current = false;
      const mine = draft.holder?.personId === personId && draft.state === "editing";
      setState((s) => ({
        status: mine ? "editing" : "readonly",
        draft,
        doc: draft.document,
        dirty: false,
        problem: null,
        loadSeq: s.loadSeq + 1,
      }));
    },
    [personId],
  );

  const reload = useCallback(async () => {
    if (routeId === null) return;
    try {
      adopt(await routesApi.openDraft(siteId, routeId));
    } catch (err) {
      setState((s) => ({ ...s, status: "error", problem: err }));
    }
  }, [adopt, siteId, routeId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const readOnly = useCallback((problem: unknown) => {
    setState((s) => ({ ...s, status: "readonly", problem }));
  }, []);

  const save = useCallback(async () => {
    const d = draftRef.current;
    if (routeId === null || d === null || !dirty.current || saving.current) return;
    saving.current = true;
    const doc = docRef.current;
    try {
      const saved = await routesApi.saveDraft(siteId, routeId, d.revision, d.fencing, doc);
      draftRef.current = { ...d, revision: saved.revision, document: doc };
      if (docRef.current === doc) dirty.current = false;
      setState((s) => ({ ...s, dirty: dirty.current, draft: draftRef.current }));
    } catch (err) {
      const kind = leaseProblem(err, "route-published");
      if (kind === "reload") await reload();
      else if (kind === "readonly") readOnly(err);
      else setState((s) => ({ ...s, problem: err }));
    } finally {
      saving.current = false;
    }
  }, [siteId, routeId, reload, readOnly]);

  const renew = useCallback(() => {
    const d = draftRef.current;
    if (routeId === null || d === null) return Promise.resolve();
    return routesApi.renewLease(siteId, routeId, d.fencing);
  }, [siteId, routeId]);
  const saveTick = useCallback(() => void save(), [save]);
  useLeaseTimers({ editing: state.status === "editing", save: saveTick, renew, onLost: readOnly });

  const actions: RouteDraftActions = {
    setDoc(next) {
      if (state.status !== "editing" && state.status !== "local") return;
      docRef.current = next;
      dirty.current = state.status === "editing";
      setState((s) => ({ ...s, doc: next, dirty: dirty.current }));
    },
    async takeOver() {
      if (routeId === null) return;
      try {
        await routesApi.takeOver(siteId, routeId);
        await reload();
      } catch (err) {
        setState((s) => ({ ...s, problem: err }));
      }
    },
    reload,
    flush: save,
    fencing: () => draftRef.current?.fencing ?? null,
  };
  return [state, actions];
}
