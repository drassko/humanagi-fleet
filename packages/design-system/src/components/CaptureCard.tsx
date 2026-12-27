import { Download, FileText } from "lucide-react";
import { Icon } from "./Icon";

/** What the top of the card shows (docs/design-system/components/CaptureCard.md). */
export type CaptureMedia =
  | { kind: "image"; src: string; alt: string }
  /** `href` absent: the file has no link (an install without object storage); no Download link. */
  | { kind: "file"; href?: string; fileName: string; sizeBytes: number };

export interface CaptureCardProps {
  media: CaptureMedia;
  /** The POI as the robot named it; null shows "No POI". */
  poi: string | null;
  /** F-15b: the platform POI the capture is linked to; shown in place of `poi`. */
  poiName?: string;
  /** F-15b: why an unlinked capture has no POI, shown under the robot's text in muted text. */
  poiNote?: string;
  /** Sensor and output, for example "Visual camera · image". */
  source: string;
  /** Already formatted in the site's timezone, with recency: "Received 10:42 · 4 min ago". */
  receivedAt: string;
  /** F-12 has no analysis yet; F-20 adds the waiting and result states. */
  analysis: { state: "none" };
}

/** "80.6 KB", "2.4 MB": decimal units, one decimal place. */
export function formatBytes(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1000;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return `${value.toFixed(1)} ${units[unit] ?? "TB"}`;
}

/**
 * One sensor capture at one POI (F-12): the image or file, what it is, and when
 * it arrived. Sensor images keep their own palettes: never tinted by theme.
 */
export function CaptureCard({
  media,
  poi,
  poiName,
  poiNote,
  source,
  receivedAt,
  analysis,
}: CaptureCardProps) {
  return (
    <article className="flex flex-col overflow-hidden rounded-lg border border-hf-subtle bg-hf-surface text-hf-primary">
      <div className="flex aspect-4/3 items-center justify-center border-b border-hf-subtle bg-hf-raised">
        {media.kind === "image" ? (
          <img src={media.src} alt={media.alt} className="size-full object-contain" />
        ) : (
          <div className="flex flex-col items-center gap-2 p-4 text-center">
            <span className="text-hf-secondary">
              <Icon icon={FileText} size={20} />
            </span>
            <span className="font-data text-data break-all text-hf-secondary">
              {media.fileName}
            </span>
            <span className="font-data text-data text-hf-muted">
              {formatBytes(media.sizeBytes)}
            </span>
            {media.href === undefined ? null : (
              <a
                href={media.href}
                download={media.fileName}
                className="inline-flex items-center gap-1 rounded-sm text-hf-accent underline outline-none focus-visible:ring-2 focus-visible:ring-hf-focus focus-visible:ring-offset-2 focus-visible:ring-offset-hf-canvas"
              >
                <Icon icon={Download} size={16} />
                Download
              </a>
            )}
          </div>
        )}
      </div>
      <div className="flex flex-col gap-1 p-4">
        <h3 className="text-h3 break-words">{poiName ?? poi ?? "No POI"}</h3>
        {poiName === undefined && poiNote !== undefined ? (
          <span className="text-small break-words text-hf-muted">{poiNote}</span>
        ) : null}
        <span className="text-small break-words text-hf-secondary">{source}</span>
        <span className="text-small text-hf-secondary">{receivedAt}</span>
        {analysis.state === "none" ? (
          <span className="text-small text-hf-muted">Not analysed yet</span>
        ) : null}
      </div>
    </article>
  );
}
