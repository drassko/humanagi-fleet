/**
 * Today's mission-file names for sensor settings and actions (F-18a design §3.6,
 * F-11's renames; F18a-A4). Keyed by `<sensor type id>@<major>`. A parameter not
 * listed keeps its descriptor name; an action is written only for sensors whose
 * legacy entries carry one (the visual camera: `start`, `capture`, `stop`).
 * Correcting a name is a data change here.
 */
export interface LegacySensorNames {
  /** Descriptor parameter → mission-file key. */
  params: Readonly<Record<string, string>>;
  /** Whether a measure entry carries `"action": <action id>`. */
  withAction: boolean;
}

export const LEGACY_SENSOR_NAMES: Readonly<Record<string, LegacySensorNames>> = {
  // navigation_config.json: "emissivity / transmissivity / reflected_temp_C".
  "optris.pi-thermal@1": { params: { reflected_temp_c: "reflected_temp_C" }, withAction: false },
  "sorama.l642v-plus@1": { params: {}, withAction: false },
  "generic.ultrasonic-microphone@1": { params: {}, withAction: false },
  "luxonis.oak-camera@1": { params: {}, withAction: true },
};

export function legacyNames(sensorTypeId: string, major: number): LegacySensorNames {
  return LEGACY_SENSOR_NAMES[`${sensorTypeId}@${major}`] ?? { params: {}, withAction: false };
}
