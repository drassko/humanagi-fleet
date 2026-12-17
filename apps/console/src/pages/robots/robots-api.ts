/**
 * The F-07 robot routes as the console calls them (Technical Plan §10): one
 * site at a time; a refusal becomes an `ApiError` (see ../people-api.ts).
 */
import { call, refusalText as baseRefusal, type Page } from "../people-api";

export type CertificateState =
  "retired" | "valid" | "expired" | "token_issued" | "revoked" | "not_enrolled";

export interface Robot {
  id: string;
  name: string;
  model: { id: string; code: string; name: string };
  hardwareSerial: string;
  role: "inspection" | "guide";
  legacyName: string | null;
  certificateState: CertificateState;
  notAfter: string | null;
  tokenExpiresAt: string | null;
}

export interface RobotModel {
  id: string;
  code: string;
  name: string;
  footprintM: number[] | null;
  maxSpeedMps: number | null;
  stepHeightM: number | null;
  specsStatus: "to_confirm" | "confirmed";
}

/** A model's physical specs in words; never 0 or blank (F-07, Technical Plan §10). */
export function modelSpecsText(m: RobotModel): string {
  const { footprintM: f, maxSpeedMps: v, stepHeightM: h } = m;
  if (m.specsStatus === "to_confirm" || f === null || v === null || h === null) {
    return "To confirm (robot specs pending)";
  }
  return `Footprint ${f.map((x) => x.toFixed(2)).join(" × ")} m · max speed ${v.toFixed(1)} m/s · step height ${h.toFixed(2)} m`;
}

export interface IssuedToken {
  token: string;
  tokenId: string;
  expiresAt: string;
}

const json = (body: unknown) => JSON.stringify(body);
const base = (siteId: string) => `/v1/sites/${siteId}/robots`;

export const robotsApi = {
  models: () => call<RobotModel[]>("/v1/robot-models"),
  list: (siteId: string, cursor?: string) =>
    call<Page<Robot>>(
      `${base(siteId)}?limit=100${cursor === undefined ? "" : `&cursor=${encodeURIComponent(cursor)}`}`,
    ),
  register: (
    siteId: string,
    body: {
      name: string;
      modelId: string;
      hardwareSerial: string;
      role: Robot["role"];
      legacyName?: string;
    },
  ) => call<Robot>(base(siteId), { method: "POST", body: json(body) }),
  move: (siteId: string, robotId: string, toSiteId: string) =>
    call<Robot>(`${base(siteId)}/${robotId}/move`, { method: "POST", body: json({ toSiteId }) }),
  revoke: (siteId: string, robotId: string) =>
    call<Robot>(`${base(siteId)}/${robotId}/revoke`, { method: "POST" }),
  retire: (siteId: string, robotId: string) =>
    call<Robot>(`${base(siteId)}/${robotId}/retire`, { method: "POST" }),
  issueToken: (siteId: string, robotId: string) =>
    call<IssuedToken>(`${base(siteId)}/${robotId}/enrollment-token`, { method: "POST" }),
  cancelToken: (siteId: string, robotId: string) =>
    call<undefined>(`${base(siteId)}/${robotId}/enrollment-token`, { method: "DELETE" }),
};

/** One sentence per refusal of the robot pages; others as the people pages say them. */
export function robotRefusalText(err: unknown): string {
  const type = (err as { type?: string } | null)?.type;
  switch (type) {
    case "robot-serial-taken":
      return "Another robot of this tenant already has this serial number.";
    case "robot-name-taken":
      return "Another robot of this tenant already has this name.";
    case "enrollment-unavailable":
      return "Robot enrollment is not set up on this installation. Ask the platform operator.";
    case "not-found":
      return "The robot is no longer at this site, or was retired.";
    case "validation":
      return "This change is not possible for the robot as it is now.";
    default:
      return baseRefusal(err);
  }
}
