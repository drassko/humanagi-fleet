/**
 * A robot's captures and uploads (F-12 §10): the newest verified captures at
 * its site, with signed links, and what is still on the robot.
 * `robot.captures.changed` invalidates both keys (LiveProvider), and a site
 * reload reloads them (SITE_RELOAD_KEYS). While the page is visible they are
 * read again at 80 % of the links' lifetime, so no link expires on an idle page.
 */
import { useQuery, type QueryKey } from "@tanstack/react-query";
import { SIGNED_LINK_TTL_S } from "@humanagi/shared/files";
import { call } from "../people-api";

export interface CaptureItem {
  id: string;
  runId: string;
  fileId: string;
  poi: string | null;
  task: string | null;
  slot: string;
  output: string;
  dataKind: string;
  contentType: string;
  size: number;
  verifiedAt: string;
  /** A signed same-origin link; null when the install has no object storage configured. */
  fileUrl: string | null;
}

export interface CapturePage {
  items: CaptureItem[];
  nextCursor: string | null;
}

export interface UploadRefusal {
  runId: string | null;
  fileId: string;
  reason: string;
  count: number;
  lastAt: string;
}

export interface UploadStatus {
  listedFiles: number;
  listedBytes: number;
  runsAwaiting: number;
  kitChanged: boolean;
  refusals: UploadRefusal[];
}

export const robotCapturesKey = (robotId: string): QueryKey => ["robot-captures", robotId];
export const robotUploadsKey = (robotId: string): QueryKey => ["robot-uploads", robotId];

/** The robot page shows six cards (§10). */
export const CAPTURES_SHOWN = 6;
/** Read again at 80 % of a signed link's lifetime. */
export const LINK_REFRESH_MS = Math.round(SIGNED_LINK_TTL_S * 1000 * 0.8);

const base = (siteId: string, robotId: string) => `/v1/sites/${siteId}/robots/${robotId}`;

export const captureApi = {
  captures: (siteId: string, robotId: string) =>
    call<CapturePage>(`${base(siteId, robotId)}/captures?limit=${CAPTURES_SHOWN}`),
  uploads: (siteId: string, robotId: string) =>
    call<UploadStatus>(`${base(siteId, robotId)}/uploads`),
};

/** Query options, shared by the hooks and the tests. */
export function capturesQuery(siteId: string | undefined, robotId: string) {
  return {
    queryKey: robotCapturesKey(robotId),
    queryFn: () => captureApi.captures(siteId ?? "", robotId),
    enabled: siteId !== undefined,
    refetchInterval: LINK_REFRESH_MS,
    // Only while the page is visible: TanStack Query's default, stated.
    refetchIntervalInBackground: false,
  };
}

export function uploadsQuery(siteId: string | undefined, robotId: string) {
  return {
    queryKey: robotUploadsKey(robotId),
    queryFn: () => captureApi.uploads(siteId ?? "", robotId),
    enabled: siteId !== undefined,
    refetchInterval: LINK_REFRESH_MS,
    refetchIntervalInBackground: false,
  };
}

export const useRobotCaptures = (siteId: string | undefined, robotId: string) =>
  useQuery(capturesQuery(siteId, robotId));

export const useRobotUploads = (siteId: string | undefined, robotId: string) =>
  useQuery(uploadsQuery(siteId, robotId));
