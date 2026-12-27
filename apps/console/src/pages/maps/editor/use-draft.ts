/**
 * The draft as the editor holds it (F-15a design §3; plan item 33): opened
 * once (taking a free lease), renewed every 30 s, saved whole every 2 s while
 * it changed, with its revision and fencing number. A stale revision reloads
 * the draft; a take-over or a lapsed lease turns the page read-only. Undo and
 * redo are document snapshots, in the browser. New node ids come from a pool
 * reserved from the Map's counter in blocks of 50.
 */
import {
  History,
  fromVersion,
  type MapDocument,
  type VersionGraphInput,
} from "@humanagi/shared/maps/editor";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, call } from "../../people-api";
import { editorApi, type DraftView } from "./editor-api";

export const SAVE_MS = 2000;
export const RENEW_MS = 30_000;
export const ID_BLOCK = 50;

export type DraftStatus = "loading" | "editing" | "readonly" | "publishing" | "error";

export interface DraftState {
  status: DraftStatus;
  draft: DraftView | null;
  doc: MapDocument | null;
  /** The draft's base version as a document, for the ratchet and the publish summary. */
  base: MapDocument | null;
  /** Why the page is read-only or failed, as the api said it. */
  problem: unknown;
  saving: boolean;
  dirty: boolean;
  canUndo: boolean;
  canRedo: boolean;
}

export interface DraftActions {
  apply(next: MapDocument): void;
  undo(): void;
  redo(): void;
  /** The next reserved node id; throws when the pool is empty (the editor waits for it). */
  allocate(): number;
  takeOver(): Promise<void>;
  discard(): Promise<void>;
  rollback(number: number): Promise<void>;
  reload(): Promise<void>;
  /** Saves now if there are unsaved changes (before publishing). */
  flush(): Promise<void>;
  markPublishing(): void;
}

async function baseDocument(siteId: string, number: number): Promise<MapDocument> {
  const [graph, zones, notes, pois] = await Promise.all([
    call<VersionGraphInput>(`/v1/sites/${siteId}/map-versions/${number}/graph`),
    editorApi.zones(siteId, number),
    editorApi.notes(siteId, number),
    // F-15b: the base's POIs, for the node-pose warning and the compare panel.
    editorApi.pois(siteId, number),
  ]);
  return fromVersion(
    { ...graph, extraKeys: graph.extraKeys ?? [] },
    { zones: zones.items, notes: notes.items, pois: pois.items },
  );
}

export function useDraft(
  siteId: string,
  mapId: string,
  personId: string,
): [DraftState, DraftActions] {
  const [state, setState] = useState<DraftState>({
    status: "loading",
    draft: null,
    doc: null,
    base: null,
    problem: null,
    saving: false,
    dirty: false,
    canUndo: false,
    canRedo: false,
  });
  const history = useRef<History | null>(null);
  const draftRef = useRef<DraftView | null>(null);
  const dirty = useRef(false);
  const saving = useRef(false);
  const pool = useRef<number[]>([]);
  const reserving = useRef(false);

  const refill = useCallback(async () => {
    const d = draftRef.current;
    if (d === null || reserving.current || pool.current.length >= 10) return;
    reserving.current = true;
    try {
      const r = await editorApi.reserveIds(siteId, mapId, d.fencing, ID_BLOCK);
      for (let i = 0; i < r.count; i += 1) pool.current.push(r.first + i);
    } catch {
      // A failed reservation is retried on the next allocation.
    } finally {
      reserving.current = false;
    }
  }, [siteId, mapId]);

  const adopt = useCallback(
    async (draft: DraftView) => {
      draftRef.current = draft;
      history.current = new History(draft.document);
      dirty.current = false;
      const mine = draft.holder?.personId === personId;
      const base = await baseDocument(siteId, draft.baseVersion);
      setState((s) => ({
        ...s,
        status:
          draft.state === "publishing"
            ? "publishing"
            : mine && draft.state === "editing"
              ? "editing"
              : "readonly",
        draft,
        doc: draft.document,
        base,
        problem: null,
        dirty: false,
        canUndo: false,
        canRedo: false,
      }));
      if (mine) void refill();
    },
    [personId, siteId, refill],
  );

  const reload = useCallback(async () => {
    try {
      await adopt(await editorApi.openDraft(siteId, mapId));
    } catch (err) {
      setState((s) => ({ ...s, status: "error", problem: err }));
    }
  }, [adopt, siteId, mapId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const readOnly = useCallback((problem: unknown) => {
    setState((s) => ({ ...s, status: "readonly", problem }));
  }, []);

  const save = useCallback(async () => {
    const d = draftRef.current;
    const h = history.current;
    if (d === null || h === null || !dirty.current || saving.current) return;
    saving.current = true;
    setState((s) => ({ ...s, saving: true }));
    const doc = h.current;
    try {
      const saved = await editorApi.saveDraft(siteId, mapId, d.revision, d.fencing, doc);
      draftRef.current = { ...d, revision: saved.revision, document: doc };
      if (h.current === doc) dirty.current = false;
      setState((s) => ({ ...s, saving: false, dirty: dirty.current, draft: draftRef.current }));
    } catch (err) {
      saving.current = false;
      setState((s) => ({ ...s, saving: false }));
      const type = err instanceof ApiError ? err.type : "";
      if (type === "draft-revision-stale") {
        await reload();
        setState((s) => ({ ...s, problem: err }));
      } else if (
        type === "draft-taken-over" ||
        type === "lease-required" ||
        type === "map-not-current"
      ) {
        readOnly(err);
      } else {
        setState((s) => ({ ...s, problem: err }));
      }
      return;
    }
    saving.current = false;
  }, [siteId, mapId, reload, readOnly]);

  // Saves every 2 s while there are changes.
  useEffect(() => {
    if (state.status !== "editing") return;
    const timer = setInterval(() => void save(), SAVE_MS);
    return () => clearInterval(timer);
  }, [state.status, save]);

  // Renews the lease every 30 s.
  useEffect(() => {
    if (state.status !== "editing") return;
    const timer = setInterval(() => {
      const d = draftRef.current;
      if (d === null) return;
      editorApi.renewLease(siteId, mapId, d.fencing).catch((err: unknown) => readOnly(err));
    }, RENEW_MS);
    return () => clearInterval(timer);
  }, [state.status, siteId, mapId, readOnly]);

  const actions: DraftActions = {
    apply(next) {
      const h = history.current;
      if (h === null || state.status !== "editing") return;
      h.apply(next);
      dirty.current = true;
      setState((s) => ({
        ...s,
        doc: h.current,
        dirty: true,
        canUndo: h.canUndo,
        canRedo: h.canRedo,
      }));
    },
    undo() {
      const h = history.current;
      if (h === null) return;
      const before = h.current;
      const after = h.undo();
      if (after !== before) dirty.current = true;
      setState((s) => ({
        ...s,
        doc: after,
        dirty: dirty.current,
        canUndo: h.canUndo,
        canRedo: h.canRedo,
      }));
    },
    redo() {
      const h = history.current;
      if (h === null) return;
      const before = h.current;
      const after = h.redo();
      if (after !== before) dirty.current = true;
      setState((s) => ({
        ...s,
        doc: after,
        dirty: dirty.current,
        canUndo: h.canUndo,
        canRedo: h.canRedo,
      }));
    },
    allocate() {
      const id = pool.current.shift();
      void refill();
      if (id === undefined) throw new Error("No node ids are reserved yet. Try again in a moment.");
      return id;
    },
    async takeOver() {
      try {
        await editorApi.takeOver(siteId, mapId);
        await reload();
      } catch (err) {
        setState((s) => ({ ...s, problem: err }));
      }
    },
    async discard() {
      const d = draftRef.current;
      if (d === null) return;
      try {
        await adopt(await editorApi.discard(siteId, mapId, d.fencing));
      } catch (err) {
        setState((s) => ({ ...s, problem: err }));
      }
    },
    async rollback(number) {
      const d = draftRef.current;
      if (d === null) return;
      try {
        await save();
        await adopt(await editorApi.rollback(siteId, number, d.fencing));
      } catch (err) {
        setState((s) => ({ ...s, problem: err }));
      }
    },
    reload,
    flush: save,
    markPublishing() {
      setState((s) => ({ ...s, status: "publishing" }));
    },
  };
  return [state, actions];
}
