import { ChevronDown } from "lucide-react";
import { useState } from "react";
import { Icon } from "./Icon";
import { PoiDiamond, type PoiState } from "./PoiDiamond";

/** One stop of a run, as the page words it (F-18b, PoiProgress.md). */
export interface PoiProgressRow {
  /** Stable key, the POI ID. */
  id: string;
  /** The POI's name, or the page's "Unknown POI" wording. */
  name: string;
  state: PoiState;
  /** The reason line under the name, or null. */
  reason: string | null;
  /** Further reasons after the main one (lost captures, skipped tasks). */
  extras?: readonly string[];
  /** What opening the row lists: captures, lost reasons, skip reasons. */
  details?: readonly string[];
}

export interface PoiProgressProps {
  rows: readonly PoiProgressRow[];
  /** Stops with an outcome; with `total`, shown as "POI n of m". */
  counted: number;
  total: number;
}

const WORDS: Record<PoiState, string> = {
  pending: "Pending",
  captured: "Captured",
  uploaded: "Uploaded",
  lost: "Captures lost",
  skipped: "Skipped",
  not_started: "Not started",
  not_captured: "Not captured",
  progress_unknown: "Progress unknown",
  on_robot: "On robot",
};

function Row({ row }: { row: PoiProgressRow }) {
  const [open, setOpen] = useState(false);
  const lines = [row.reason, ...(row.extras ?? [])].filter((x): x is string => x !== null);
  const details = row.details ?? [];
  const body = (
    <>
      <span className="mt-1">
        <PoiDiamond state={row.state} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex flex-wrap items-baseline gap-2">
          <span className="text-body-strong text-hf-primary">{row.name}</span>
          <span className="text-small text-hf-secondary">{WORDS[row.state]}</span>
        </span>
        {lines.length > 0 ? (
          <span className="text-small text-hf-muted">{lines.join(" · ")}</span>
        ) : null}
        {open && details.length > 0 ? (
          <ul className="mt-1 flex flex-col gap-1 text-small text-hf-secondary">
            {details.map((d, i) => (
              <li key={i}>{d}</li>
            ))}
          </ul>
        ) : null}
      </span>
    </>
  );
  return (
    <li>
      {details.length > 0 ? (
        <button
          type="button"
          className="flex w-full items-start gap-3 rounded-md px-2 py-2 text-left outline-none hover:bg-hf-raised focus-visible:ring-2 focus-visible:ring-hf-focus focus-visible:ring-offset-2 focus-visible:ring-offset-hf-canvas"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
        >
          {body}
          <span className={`mt-1 text-hf-secondary ${open ? "rotate-180" : ""}`}>
            <Icon icon={ChevronDown} />
          </span>
        </button>
      ) : (
        <div className="flex items-start gap-3 px-2 py-2">{body}</div>
      )}
    </li>
  );
}

/**
 * A run's points of interest with each one's state (F-18b, PoiProgress.md): a
 * diamond and a word per state, the reason beneath, and a row that opens inline
 * to list its captures and reasons. The value column waits for analysis (F-20).
 */
export function PoiProgress({ rows, counted, total }: PoiProgressProps) {
  return (
    <div className="flex flex-col gap-2">
      <p className="text-small text-hf-secondary">
        POI <span className="font-data text-data">{counted}</span> of{" "}
        <span className="font-data text-data">{total}</span>
      </p>
      <ul className="flex flex-col">
        {rows.map((r) => (
          <Row key={r.id} row={r} />
        ))}
      </ul>
    </div>
  );
}
