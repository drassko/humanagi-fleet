/**
 * A point of interest's diamond (F-18b, PoiProgress.md): the map's POI shape at
 * 12 px, one variant per progress state. Neutral: no status, severity or accent
 * colour (rule 22, CLAUDE.md §20.3); states differ by shape, and the word beside
 * the diamond always says which.
 */
export type PoiState =
  | "pending"
  | "captured"
  | "uploaded"
  | "lost"
  | "skipped"
  | "not_started"
  | "not_captured"
  | "progress_unknown"
  | "on_robot";

export interface PoiDiamondProps {
  state: PoiState;
}

type Shape =
  "outline" | "half" | "filled" | "dashed" | "slash" | "outlineSlash" | "question" | "dot";

const SHAPES: Record<PoiState, { shape: Shape; toneClass: string }> = {
  pending: { shape: "outline", toneClass: "text-hf-muted" },
  captured: { shape: "half", toneClass: "text-hf-secondary" },
  uploaded: { shape: "filled", toneClass: "text-hf-secondary" },
  lost: { shape: "outlineSlash", toneClass: "text-hf-secondary" },
  skipped: { shape: "dashed", toneClass: "text-hf-secondary" },
  not_started: { shape: "slash", toneClass: "text-hf-muted" },
  not_captured: { shape: "slash", toneClass: "text-hf-muted" },
  progress_unknown: { shape: "question", toneClass: "text-hf-muted" },
  on_robot: { shape: "dot", toneClass: "text-hf-muted" },
};

const DIAMOND = "M6 1 L11 6 L6 11 L1 6 Z";

/** The diamond alone; decorative (the state's word carries the meaning). */
export function PoiDiamond({ state }: PoiDiamondProps) {
  const { shape, toneClass } = SHAPES[state];
  return (
    <span className={`inline-flex size-3 shrink-0 ${toneClass}`} aria-hidden="true">
      <svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor">
        {shape === "filled" ? (
          <path d={DIAMOND} fill="currentColor" strokeWidth="1.5" />
        ) : (
          <path
            d={DIAMOND}
            strokeWidth="1.5"
            {...(shape === "dashed" ? { strokeDasharray: "2 1.5" } : {})}
          />
        )}
        {shape === "half" ? (
          <path d="M1 6 L11 6 L6 11 Z" fill="currentColor" stroke="none" />
        ) : null}
        {shape === "slash" || shape === "outlineSlash" ? (
          <path d="M3 9 L9 3" strokeWidth="1.5" />
        ) : null}
        {shape === "question" ? (
          <path d="M4.8 4.9 Q6 3.4 7.2 4.6 Q7.6 5.6 6 6.4 L6 7.2 M6 8.4 L6 8.6" strokeWidth="1.2" />
        ) : null}
        {shape === "dot" ? (
          <circle cx="6" cy="6" r="1.5" fill="currentColor" stroke="none" />
        ) : null}
      </svg>
    </span>
  );
}
