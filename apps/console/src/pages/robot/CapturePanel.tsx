/**
 * The robot page's "Latest capture" panel (F-12 §10): up to six CaptureCards,
 * one upload line ("12 files · 38 MB listed, not yet verified", or "All
 * uploaded"), a notice when the sensor kit changed during a run, and the
 * refused files with their reasons in plain words.
 */
import {
  CaptureCard,
  EmptyState,
  formatBytes,
  Notice,
  type CaptureMedia,
} from "@humanagi/design-system";
import { Camera } from "lucide-react";
import { useNow } from "../fleet/use-now";
import { ago, clockTime } from "../fleet/view";
import {
  poiReasonText,
  useRobotCaptures,
  useRobotUploads,
  type CaptureItem,
  type UploadStatus,
} from "./capture-api";

/** A refusal's reason in plain words (§4.6). */
export function refusalText(reason: string): string {
  switch (reason) {
    case "FILE_SHA256_MISMATCH":
      return "Size or checksum doesn't match what the robot sent";
    case "FILE_SHA256_CONFLICT":
      return "Checksum doesn't match the manifest";
    case "TOO_LARGE":
      return "Larger than the manifest or the platform allows";
    case "UNKNOWN_RUN":
      return "Run not known to the platform";
    case "MANIFEST_INVALID":
      return "Manifest isn't valid";
    case "MANIFEST_CONFLICT":
      return "Manifest changes entries already accepted";
    case "NOT_LISTED":
      return "Not listed in an accepted manifest";
    case "SENSOR_NOT_ATTACHED":
      return "Sensor not on the run's kit";
    default:
      return "Refused";
  }
}

/** The upload line under the cards. */
export function uploadLine(u: UploadStatus): string {
  if (u.listedFiles === 0) return "All uploaded";
  const files = u.listedFiles === 1 ? "1 file" : `${u.listedFiles} files`;
  return `${files} · ${formatBytes(u.listedBytes)} listed, not yet verified`;
}

/**
 * An image when its stored Content-Type is an image, as the signer decides
 * (inline for images, attachment otherwise; F-12 §9); a download otherwise.
 */
export function mediaOf(c: CaptureItem): CaptureMedia {
  if (c.contentType.startsWith("image/") && c.fileUrl !== null) {
    const at = c.linkedPoi?.name ?? c.poi ?? "no POI";
    return { kind: "image", src: c.fileUrl, alt: `${c.output} at ${at}` };
  }
  return {
    kind: "file",
    ...(c.fileUrl === null ? {} : { href: c.fileUrl }),
    fileName: c.fileId,
    sizeBytes: c.size,
  };
}

function Refusals({ refusals, now }: { refusals: UploadStatus["refusals"]; now: number }) {
  const files = refusals.length === 1 ? "1 file refused" : `${refusals.length} files refused`;
  return (
    <details className="text-small">
      <summary className="cursor-pointer rounded-sm text-hf-primary outline-none focus-visible:ring-2 focus-visible:ring-hf-focus focus-visible:ring-offset-2 focus-visible:ring-offset-hf-canvas">
        {files}
      </summary>
      <ul className="mt-2 flex flex-col gap-2">
        {refusals.map((f) => (
          <li key={`${f.runId ?? "none"}/${f.fileId}/${f.reason}`} className="flex flex-col">
            <span className="font-data text-data break-all text-hf-primary">{f.fileId}</span>
            <span className="text-hf-secondary">{refusalText(f.reason)}</span>
            <span className="text-hf-muted">
              {f.count === 1 ? "Once" : `${f.count} times`} · last {clockTime(f.lastAt)} ·{" "}
              {ago(now - Date.parse(f.lastAt))}
            </span>
          </li>
        ))}
      </ul>
    </details>
  );
}

export function CapturePanel({ siteId, robotId }: { siteId: string; robotId: string }) {
  const captures = useRobotCaptures(siteId, robotId);
  const uploads = useRobotUploads(siteId, robotId);
  const now = useNow(30_000);
  const items = captures.data?.items ?? [];
  const u = uploads.data;
  return (
    <div className="flex flex-col gap-3">
      {captures.isError ? (
        <Notice tone="error" title="Captures could not be loaded." />
      ) : items.length === 0 ? (
        <EmptyState icon={Camera} title="No captures yet." />
      ) : (
        <ul className="grid grid-cols-[repeat(auto-fill,minmax(12rem,1fr))] gap-3">
          {items.map((c) => (
            <li key={c.id}>
              <CaptureCard
                media={mediaOf(c)}
                poi={c.poi}
                {...(c.linkedPoi === null ? {} : { poiName: c.linkedPoi.name })}
                {...(c.poiReason === null ? {} : { poiNote: poiReasonText(c.poiReason) })}
                source={`${c.slot} · ${c.output}`}
                receivedAt={`Received ${clockTime(c.verifiedAt)} · ${ago(now - Date.parse(c.verifiedAt))}`}
                analysis={{ state: "none" }}
              />
            </li>
          ))}
        </ul>
      )}
      {u === undefined ? null : (
        <>
          <p className="text-small text-hf-secondary">{uploadLine(u)}</p>
          {u.kitChanged ? <Notice tone="info" title="Sensor kit changed during a run" /> : null}
          {u.refusals.length > 0 ? <Refusals refusals={u.refusals} now={now} /> : null}
        </>
      )}
    </div>
  );
}
