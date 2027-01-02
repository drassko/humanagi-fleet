// Uploads for a dispatched mission (F-18b §8): the captures a simulated robot
// makes at stop `measure` steps go into the run's manifest through the robot's
// own Uploader (the one ScriptUploads holds, so a run has one manifest), each on
// the camera's current slot with synthetic image bytes. When the run ends, its
// manifest is marked final. A run with no entry sends no manifest (F-12 needs
// at least one entry). Dev and CI only.
import { syntheticJpeg } from "../fixtures/synthetic/payloads.js";
import type { ScriptUploads } from "./script.js";

export class MissionUploads {
  constructor(private readonly uploads: ScriptUploads) {}

  /** SimRobotOptions.onCaptures: one file per capture, tagged with its node reference. */
  captured(runId: string, captures: readonly { poiRef: string }[]): void {
    if (runId === "") return;
    for (const c of captures) {
      this.uploads.uploader.capture(runId, {
        data: syntheticJpeg(),
        slot: this.uploads.slot,
        output: "image",
        poi: c.poiRef,
      });
    }
  }

  /**
   * SimRobotOptions.onRunClosed: the run's last manifest is final, whether its
   * entries came from captures or from script skips. A run with no entry has no
   * manifest to finish.
   */
  closed(runId: string): void {
    const status = this.uploads.uploader.status(runId);
    if (status === undefined || status.final) return;
    this.uploads.uploader.finish(runId);
  }
}
