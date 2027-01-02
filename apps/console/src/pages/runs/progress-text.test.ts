// Synthetic test data (CLAUDE.md §5.2).
import { describe, expect, it } from "vitest";
import type { Reason } from "@humanagi/shared/missions/progress";
import { reasonText } from "./progress-text";

describe("reasonText (F-18b §4): one sentence per reason code", () => {
  const cases: [Reason, string][] = [
    [{ code: "uploading", params: { verified: 1, total: 3 } }, "Uploading 1 of 3"],
    [{ code: "will_not_arrive", params: { listed: 1 } }, "1 capture will not arrive"],
    [{ code: "awaiting_analysis", params: {} }, "Waiting for analysis"],
    [{ code: "captures_lost", params: { count: 2 } }, "2 captures lost"],
    [{ code: "skipped", params: { reason: "Path blocked", more: 0 } }, "Path blocked"],
    [{ code: "skipped", params: { reason: "Path blocked", more: 2 } }, "Path blocked (+2 more)"],
    [
      { code: "run_never_started", params: { missionReason: "delivery_expired" } },
      "Run never started. Q-07 did not take the files in time. Dispatch again when it is online.",
    ],
    [
      { code: "uploads_not_supported", params: {} },
      "Uploads from this robot are not supported yet (F-34)",
    ],
    [
      { code: "uploads_ended", params: { missionReason: "robot_retired" } },
      "Uploads ended before this POI was reported. Q-07 was retired.",
    ],
    [
      { code: "end_unobserved", params: { missionReason: "robot_idle" } },
      "The run ended without the robot reporting how. Q-07 is idle and not on this run.",
    ],
    [
      { code: "run_ended", params: { missionStatus: "aborted", missionReason: "cancelled" } },
      "Not captured: the run aborted. The mission was cancelled on the robot.",
    ],
    [
      { code: "run_ended", params: { missionStatus: "failed", missionReason: null } },
      "Not captured: the run failed.",
    ],
    [
      { code: "completed_without_record", params: {} },
      "The run completed, but the robot recorded no capture or skip here",
    ],
    [{ code: "tasks_skipped", params: { count: 1 } }, "1 task skipped"],
  ];
  it.each(cases)("%j", (reason, text) => {
    expect(reasonText(reason, "Q-07")).toBe(text);
  });
});
