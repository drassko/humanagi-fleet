/**
 * Aim conversion for legacy missions (F-18a design §3.5, F18a-D10): from the
 * stored frame of ADR-0057 (body pitch positive nose-down; gimbal pan positive
 * clockwise seen from above; tilt positive up) to today's robot mission fields
 * (`gimbal_pose {pan, tilt}`, `body_pose {pitch}`).
 *
 * Every row is an assumption until the edge team confirms it (F18a-A5, A10):
 * - the real missions tilt to −20 to look down at an asset, which suggests the
 *   legacy tilt is also positive up (docs/inputs/maps/SOURCE.md);
 * - BODY_TILT_PLAN's `pitch: 20` pitches nose-down to aim the acoustic camera
 *   (docs/inputs/sensors/edge-code/docs/BODY_TILT_PLAN.md);
 * - the gimbal limits are the PTU-2 driver's ±60° pan and tilt, as the A2-W kit
 *   descriptor records them (packages/sensor-schema/descriptors/
 *   humanagi.a2w-inspection-kit.yaml); the real missions stay within −60 … 20
 *   pan and −35 … 0 tilt.
 * Correcting a row is a data change here.
 */
import type { AimStep } from "../maps/editor/document.js";

export interface AxisRule {
  sign: 1 | -1;
  offsetDeg: number;
}

export interface AimConversion {
  pan: AxisRule;
  tilt: AxisRule;
  pitch: AxisRule;
  /** Legacy limits, degrees, inclusive. */
  limits: { panDeg: [number, number]; tiltDeg: [number, number]; pitchDeg: [number, number] };
  /** Whether the model's navigation stack takes `body_tilt` entries (A10). */
  bodyTilt: "supported" | "unsupported";
  unconfirmed: true;
  source: string;
}

const KEEP: AxisRule = { sign: 1, offsetDeg: 0 };

/** Per robot model code (`robot_models.code`). */
export const AIM_CONVERSION: Readonly<Record<string, AimConversion>> = {
  "A2-W": {
    pan: KEEP,
    tilt: KEEP,
    pitch: KEEP,
    limits: { panDeg: [-60, 60], tiltDeg: [-60, 60], pitchDeg: [0, 34.4] },
    bodyTilt: "supported",
    unconfirmed: true,
    source: "a2w-inspection-kit.yaml (PTU limits); SOURCE.md; BODY_TILT_PLAN.md (F18a-A5, A10)",
  },
  "GO2-W": {
    pan: KEEP,
    tilt: KEEP,
    pitch: KEEP,
    limits: { panDeg: [-60, 60], tiltDeg: [-60, 60], pitchDeg: [0, 0] },
    bodyTilt: "unsupported",
    unconfirmed: true,
    source: "docs/inputs/maps/SOURCE.md (F18a-A5)",
  },
};

export interface LegacyAim {
  gimbal?: { pan: number; tilt: number };
  pitch?: number;
}

export type AimProblem = "aim_out_of_range" | "aim_unsupported" | "aim_unknown_model";

const convert = (rule: AxisRule, deg: number): number =>
  Math.round((rule.sign * deg + rule.offsetDeg) * 100) / 100;

const within = (v: number, [lo, hi]: [number, number]): boolean => v >= lo && v <= hi;

/** One aim step in legacy fields, or the reason it cannot be sent to this model. */
export function toLegacyAim(step: AimStep, model: string): LegacyAim | AimProblem {
  const c = AIM_CONVERSION[model];
  if (c === undefined) return "aim_unknown_model";
  const out: LegacyAim = {};
  if (step.bodyPitchDeg !== undefined && step.bodyPitchDeg !== 0) {
    if (c.bodyTilt === "unsupported") return "aim_unsupported";
    const pitch = convert(c.pitch, step.bodyPitchDeg);
    if (!within(pitch, c.limits.pitchDeg)) return "aim_out_of_range";
    out.pitch = pitch;
  }
  if (step.gimbal !== undefined) {
    const pan = convert(c.pan, step.gimbal.panDeg);
    const tilt = convert(c.tilt, step.gimbal.tiltDeg);
    if (!within(pan, c.limits.panDeg) || !within(tilt, c.limits.tiltDeg)) return "aim_out_of_range";
    out.gimbal = { pan, tilt };
  }
  return out;
}
