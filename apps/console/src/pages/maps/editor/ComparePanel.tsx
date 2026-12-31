import { DataTable, Field, Notice, Select, type Column } from "@humanagi/design-system";
import {
  paramLabel,
  slotLabel,
  taskChanges,
  type DocPoi,
  type TaskValue,
} from "@humanagi/shared/maps/editor";
import { useQuery } from "@tanstack/react-query";
import { GitCompare } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { editorApi, editorRefusalText, outlineKey, type Change } from "./editor-api";
import { changeLabel } from "./ReviewPanel";

export interface ComparePanelProps {
  siteId: string;
  /** The Map's version numbers, oldest first. */
  versions: number[];
  onOutline: (keys: ReadonlySet<string>) => void;
}

const KIND_WORD: Record<Change["kind"], string> = {
  added: "Added",
  removed: "Removed",
  moved: "Moved",
  changed: "Changed",
};

const shown = (v: TaskValue | undefined) =>
  v === undefined ? "default" : v === null ? "not set" : String(v);

/** A parameter id without a trailing unit word, for compare lines (no view here; TP §7). */
const bareLabel = (param: string) => {
  const words = param.split("_");
  if (words.length > 1 && ["c", "deg", "s", "ms", "m", "hz", "db"].includes(words.at(-1) ?? "")) {
    words.pop();
  }
  return paramLabel(words.join("_"), {}).toLowerCase();
};

/** A changed or moved POI's capture settings, one line per parameter (F-15d TP §7). */
export function settingLines(c: Change): string[] {
  if (!c.key.startsWith("poi:") || (c.kind !== "changed" && c.kind !== "moved")) return [];
  const before = c.before as DocPoi | null;
  const after = c.after as DocPoi | null;
  if (before?.tasks === undefined || after?.tasks === undefined) return [];
  return taskChanges(before, after).map(
    (t) => `${slotLabel(t.slot)} ${bareLabel(t.param)} ${shown(t.before)} → ${shown(t.after)}`,
  );
}

/**
 * Compares two versions of the Map (F-15a design Technical Plan §13; plan item
 * 41): added, removed and changed nodes, edges and zones, listed and outlined
 * on the canvas.
 */
export function ComparePanel({ siteId, versions, onOutline }: ComparePanelProps) {
  const last = versions[versions.length - 1] ?? null;
  const before = versions[versions.length - 2] ?? last;
  const [from, setFrom] = useState<number | null>(before);
  const [to, setTo] = useState<number | null>(last);
  const ready = from !== null && to !== null && from !== to;
  const compared = useQuery({
    queryKey: ["map-compare", siteId, from ?? 0, to ?? 0],
    queryFn: () => editorApi.compare(siteId, from ?? 0, to ?? 0),
    enabled: ready,
  });
  const changes = useMemo(
    () => (ready ? (compared.data?.changes ?? []) : []),
    [ready, compared.data],
  );
  const keys = useMemo(() => new Set(changes.map((c) => outlineKey(c.key))), [changes]);
  useEffect(() => {
    onOutline(keys);
  }, [keys, onOutline]);
  useEffect(() => () => onOutline(new Set()), [onOutline]);

  const options = versions.map((n) => ({ value: String(n), label: `Version ${n}` }));
  const columns: Column<Change>[] = [
    { key: "what", header: "What", cell: (c) => changeLabel(c.key) },
    { key: "kind", header: "Change", cell: (c) => KIND_WORD[c.kind] },
    {
      key: "settings",
      header: "Capture settings",
      cell: (c) => {
        const lines = settingLines(c);
        return lines.length === 0 ? null : (
          <ul className="flex flex-col">
            {lines.map((l) => (
              <li key={l} className="font-data text-data">
                {l}
              </li>
            ))}
          </ul>
        );
      },
    },
  ];
  return (
    <section
      aria-label="Compare versions"
      className="flex flex-col gap-3 rounded-lg bg-hf-surface p-3"
    >
      <h2 className="text-h2 text-hf-primary">Compare versions</h2>
      <div className="flex flex-wrap gap-3">
        <div className="min-w-40">
          <Field label="From">
            <Select
              options={options}
              value={from === null ? null : String(from)}
              onValueChange={(v) => setFrom(Number(v))}
            />
          </Field>
        </div>
        <div className="min-w-40">
          <Field label="To">
            <Select
              options={options}
              value={to === null ? null : String(to)}
              onValueChange={(v) => setTo(Number(v))}
            />
          </Field>
        </div>
      </div>
      {!ready ? (
        <p className="text-body text-hf-secondary">Choose two different versions.</p>
      ) : compared.isError ? (
        <Notice tone="error" title="Not compared">
          {editorRefusalText(compared.error)}
        </Notice>
      ) : (
        <>
          <p className="text-small text-hf-secondary">
            Changes are outlined on the map. The canvas shows the draft, so an element that no
            longer exists there isn't outlined.
          </p>
          <DataTable
            columns={columns}
            rows={changes}
            getRowId={(c) => c.key}
            loading={compared.isPending}
            empty={{
              icon: GitCompare,
              title: `No changes between version ${from} and version ${to}`,
            }}
          />
        </>
      )}
    </section>
  );
}
