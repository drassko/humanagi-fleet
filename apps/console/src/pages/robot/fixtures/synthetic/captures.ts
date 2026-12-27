// Synthetic test data (CLAUDE.md §5.2): capture and upload responses; the two images are the committed camera samples (docs/inputs/sensors/visual-samples).
import landscape from "../../../../../../../docs/inputs/sensors/visual-samples/samples/visual-landscape.jpg";
import portrait from "../../../../../../../docs/inputs/sensors/visual-samples/samples/visual-portrait.jpg";
import type { CaptureItem, CapturePage, UploadStatus } from "../../capture-api";

const RUN = "3f000000-0000-4000-8000-0000000000c1";

const item = (n: number, over: Partial<CaptureItem>): CaptureItem => ({
  id: `ca000000-0000-4000-8000-00000000000${n}`,
  runId: RUN,
  fileId: `capture-${n}`,
  poi: `POI-${n}`,
  task: null,
  slot: "visual",
  output: "image",
  dataKind: "image",
  contentType: "image/jpeg",
  size: 80_569,
  verifiedAt: "2026-12-18T09:58:00.000Z",
  fileUrl: landscape,
  linkedPoi: null,
  poiReason: null,
  ...over,
});

/**
 * Three captures: two images, and a file that is not an image. F-15b: the first is linked to a
 * POI, the second not swept yet, and the file unmatched with its reason.
 */
export const CAPTURES: CapturePage = {
  items: [
    item(3, {
      poi: "POI-3",
      fileUrl: portrait,
      size: 226_002,
      linkedPoi: {
        id: "9e000000-0000-4000-8000-0000000000c1",
        name: "Pump P-101",
        method: "node_given",
      },
    }),
    item(2, { poi: null, verifiedAt: "2026-12-18T09:55:00.000Z" }),
    item(1, {
      output: "capture_files",
      dataKind: "file",
      contentType: "application/octet-stream",
      size: 2_400_000,
      verifiedAt: "2026-12-18T09:50:00.000Z",
      poiReason: { code: "no_node_named", detail: { label: "POI-1", v: 4 } },
    }),
  ],
  nextCursor: null,
};

export const NO_CAPTURES: CapturePage = { items: [], nextCursor: null };

export const ALL_UPLOADED: UploadStatus = {
  listedFiles: 0,
  listedBytes: 0,
  runsAwaiting: 0,
  kitChanged: false,
  refusals: [],
};

/** Two files still on the robot, a kit change, and two refusals. */
export const BACKLOG: UploadStatus = {
  listedFiles: 2,
  listedBytes: 3_145_728,
  runsAwaiting: 1,
  kitChanged: true,
  refusals: [
    {
      runId: RUN,
      fileId: "capture-4",
      reason: "FILE_SHA256_CONFLICT",
      count: 1,
      lastAt: "2026-12-18T09:57:00.000Z",
    },
    {
      runId: null,
      fileId: "manifest.3fa9c2d1e0b4a5c6",
      reason: "SENSOR_NOT_ATTACHED",
      count: 3,
      lastAt: "2026-12-18T09:56:00.000Z",
    },
  ],
};
