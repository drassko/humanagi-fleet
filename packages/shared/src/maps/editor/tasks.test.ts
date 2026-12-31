import { describe, expect, it } from "vitest";
import type { DocPoi, MapDocument } from "./document.js";
import { EditRefused, History } from "./edit.js";
import { A2W_KIT, SYNTHETIC_KIT } from "./fixtures/synthetic/sensor-types.js";
import { setAim } from "./poi.js";
import {
  capturingSlots,
  paramLabel,
  poiRowTasks,
  pruneTasks,
  removedSlots,
  resetTaskParam,
  setTaskParam,
  taskFindings,
} from "./tasks.js";
import type { Finding } from "./validate.js";

const KIT = { id: "humanagi.a2w-inspection-kit", major: 1 };
const ID = "7a000000-0000-4000-8000-000000000001";

function doc(poi: Partial<DocPoi>): MapDocument {
  return {
    nodes: [],
    edges: [],
    zones: [],
    notes: [],
    pois: [
      {
        id: ID,
        nodeId: 3,
        name: "Burner pipe",
        sensorPlatformType: KIT,
        aim: [
          { capture: ["thermal", "acoustic"] },
          { capture: ["ultrasonic", "visual", "thermal"] },
        ],
        tasks: {},
        ...poi,
      },
    ],
    settings: { assumedRobotSpeedMps: 0.5 },
    extraKeys: [],
    header: { mapId: null, mapName: null, graphId: null, graphName: null },
  };
}

const slotOf = (name: string, kit = A2W_KIT) => {
  const s = kit.slots.find((x) => x.slot === name);
  if (s === undefined) throw new Error(name);
  return s;
};

const thermal = (params: Record<string, unknown>) => ({
  thermal: { action: "capture", params: params as Record<string, never> },
});

const rules = (fs: Finding[]) => fs.map((f) => `${f.rule}:${f.severity}:${f.id}`);
const only = (d: MapDocument, kit = A2W_KIT) => taskFindings(d, [kit]);

describe("capturingSlots", () => {
  it("lists the slots any step names, in first-use order", () => {
    expect(capturingSlots(doc({}).pois[0] as DocPoi)).toEqual([
      "thermal",
      "acoustic",
      "ultrasonic",
      "visual",
    ]);
  });
});

describe("taskFindings on the real launch kit (TP §5)", () => {
  it("has nothing to say about defaults", () => {
    expect(only(doc({}))).toEqual([]);
  });

  it("accepts changed values inside their limits", () => {
    expect(
      only(doc({ tasks: thermal({ emissivity: 0.85, frames: 5, reflected_temp_c: 30 }) })),
    ).toEqual([]);
  });

  it("warns for a clamp number past an inclusive bound, naming the value the robot uses", () => {
    const [f] = only(doc({ tasks: thermal({ frames: 25 }) }));
    expect(f).toEqual({
      rule: "task_param_range",
      id: `poi:${ID}:task:thermal:frames`,
      severity: "warning",
      detail: "Frames 25 is above 20: the robot will use 20",
    });
  });

  it("warns for a clamp number past an exclusive bound, naming the limits", () => {
    const [f] = only(doc({ tasks: thermal({ emissivity: 0.005 }) }));
    expect(f?.severity).toBe("warning");
    expect(f?.detail).toBe(
      "Emissivity 0.005 is outside 0.01 (not included) to 1: the robot clamps it",
    );
  });

  it("blocks a reject number past its bound", () => {
    const [f] = only(doc({ tasks: thermal({ interval_ms: -5 }) }));
    expect(f).toMatchObject({ rule: "task_param_range", severity: "blocks" });
    expect(f?.detail).toBe("Interval -5 ms is below 0 ms: the descriptor rejects it");
  });

  it("blocks wrong types and null where not allowed, but allows a nullable null", () => {
    expect(
      rules(
        only(doc({ tasks: thermal({ emissivity: "0.9", frames: 2.5, transmissivity: null }) })),
      ),
    ).toEqual([
      `task_param_type:blocks:poi:${ID}:task:thermal:emissivity`,
      `task_param_type:blocks:poi:${ID}:task:thermal:frames`,
      `task_param_type:blocks:poi:${ID}:task:thermal:transmissivity`,
    ]);
    expect(only(doc({ tasks: thermal({ reflected_temp_c: null }) }))).toEqual([]);
  });

  it("blocks an unknown parameter, and words a run-level one for F-18", () => {
    const fs = only(doc({ tasks: thermal({ gain: 1, thermal_range: "0-250" }) }));
    expect(fs.map((f) => f.detail)).toEqual([
      "Thermal capture has no setting 'gain'",
      "The thermal range is set per run (F-18), not per POI",
    ]);
    expect(fs.every((f) => f.rule === "task_param_unknown" && f.severity === "blocks")).toBe(true);
  });

  it("blocks a fixed parameter in params", () => {
    const fs = only(
      doc({ tasks: { ultrasonic: { action: "record", params: { duration_s: 15 } } } }),
    );
    expect(fs).toEqual([
      {
        rule: "task_param_fixed",
        id: `poi:${ID}:task:ultrasonic:duration_s`,
        severity: "blocks",
        detail: "Duration is fixed at 15 s",
      },
    ]);
  });

  it("warns once for a value under an unconfirmed parameter, without a range check", () => {
    const fs = only(
      doc({ tasks: { visual: { action: "capture", params: { roi: "0,0,10,10" } } } }),
    );
    expect(fs).toEqual([
      {
        rule: "task_param_unconfirmed",
        id: `poi:${ID}:task:visual:roi`,
        severity: "warning",
        detail: "The format of ROI is unconfirmed",
      },
    ]);
  });

  it("blocks settings for a slot no step captures, and a wrong action", () => {
    const fs = only(
      doc({
        aim: [{ capture: ["thermal"] }],
        tasks: {
          thermal: { action: "scan", params: { frames: 2 } },
          visual: { action: "capture", params: { roi: null } },
        },
      }),
    );
    expect(rules(fs)).toEqual([
      `task_slot_stray:blocks:poi:${ID}:task:visual`,
      `task_action_unknown:blocks:poi:${ID}:task:thermal`,
    ]);
    expect(fs.map((f) => f.detail)).toEqual([
      "Settings for visual, which no aim step captures",
      "Thermal has no POI action 'scan'",
    ]);
  });

  it("says nothing for a POI without a type, a type not loaded, or a slot the kit lacks", () => {
    expect(
      only(doc({ sensorPlatformType: null, aim: [], tasks: thermal({ frames: 99 }) })),
    ).toEqual([]);
    expect(
      only(
        doc({ sensorPlatformType: { id: "other.kit", major: 1 }, tasks: thermal({ frames: 99 }) }),
      ),
    ).toEqual([]);
    expect(only(doc({ aim: [{ capture: ["lidar"] }] }))).toEqual([]);
  });
});

describe("taskFindings on synthetic views (TP §5)", () => {
  const SYN = { id: "synthetic.kit", major: 1 };
  const syn = (tasks: DocPoi["tasks"], capture = ["probe"]) =>
    only(doc({ sensorPlatformType: SYN, aim: [{ capture }], tasks }), SYNTHETIC_KIT);

  it("blocks a parameter with no default left unset", () => {
    expect(syn({})).toEqual([
      {
        rule: "task_param_required",
        id: `poi:${ID}:task:probe:gain`,
        severity: "blocks",
        detail: "Set gain: it has no default",
      },
    ]);
    expect(syn({ probe: { action: "measure", params: { gain: 2 } } })).toEqual([]);
  });

  it("treats an enum value outside its list as a type error, even when unconfirmed", () => {
    expect(
      rules(syn({ probe: { action: "measure", params: { gain: 1, mode: "turbo" } } })),
    ).toEqual([`task_param_type:blocks:poi:${ID}:task:probe:mode`]);
    expect(rules(syn({ probe: { action: "measure", params: { gain: 1, mode: "slow" } } }))).toEqual(
      [`task_param_unconfirmed:warning:poi:${ID}:task:probe:mode`],
    );
  });

  it("blocks an exclusive bound under reject, naming the limits", () => {
    const fs = syn({ probe: { action: "measure", params: { gain: 1, ratio: 1 } } });
    expect(fs.map((f) => f.detail)).toEqual([
      "Ratio 1 is outside 0 (not included) to 1 (not included): the descriptor rejects it",
    ]);
  });

  it("blocks a fixed parameter even at its fixed value", () => {
    expect(rules(syn({ probe: { action: "measure", params: { gain: 1, rate: 10 } } }))).toEqual([
      `task_param_fixed:blocks:poi:${ID}:task:probe:rate`,
    ]);
  });

  it("blocks once per slot for a missing sensor type or one without a POI action", () => {
    expect(rules(syn({}, ["ghost", "idle"]))).toEqual([
      `task_sensor_unknown:blocks:poi:${ID}:task:ghost`,
      `task_no_action:blocks:poi:${ID}:task:idle`,
    ]);
  });

  it("never raises an inheritable finding", () => {
    const fs = [
      ...syn({ probe: { action: "x", params: {} }, ghost: { action: "y", params: {} } }, [
        "probe",
        "ghost",
        "idle",
      ]),
      ...syn({ probe: { action: "measure", params: { mode: 1, ratio: 3, rate: 10, zzz: 1 } } }),
      ...only(doc({ tasks: thermal({ frames: 25, interval_ms: -1 }) })),
    ];
    expect(fs.length).toBeGreaterThan(5);
    expect(fs.every((f) => f.severity === "blocks" || f.severity === "warning")).toBe(true);
  });
});

describe("poiRowTasks (TP §3)", () => {
  it("stores every capturing slot of the launch kit with its effective settings", () => {
    const rows = poiRowTasks(doc({}), [A2W_KIT]).get(ID);
    expect(rows).toEqual({
      thermal: {
        action: "capture",
        params: {},
        effective: {
          emissivity: 0.95,
          frames: 1,
          interval_ms: 6000,
          reflected_temp_c: null,
          transmissivity: 1,
        },
        sensorType: { id: "optris.pi-thermal", version: "1.0" },
      },
      acoustic: {
        action: "leak_detection",
        params: {},
        effective: {},
        sensorType: { id: "sorama.l642v-plus", version: "1.0" },
      },
      ultrasonic: {
        action: "record",
        params: {},
        effective: { duration_s: 15 },
        sensorType: { id: "generic.ultrasonic-microphone", version: "1.0" },
      },
      visual: {
        action: "capture",
        params: {},
        effective: { roi: null },
        sensorType: { id: "luxonis.oak-camera", version: "1.1" },
      },
    });
  });

  it("applies changed values, stored as entered", () => {
    const rows = poiRowTasks(doc({ tasks: thermal({ frames: 25, emissivity: 0.85 }) }), [A2W_KIT]);
    expect(rows.get(ID)?.thermal).toMatchObject({
      params: { emissivity: 0.85, frames: 25 },
      effective: { emissivity: 0.85, frames: 25, transmissivity: 1 },
    });
    expect(Object.keys(rows.get(ID)?.thermal?.effective ?? {})).toEqual([
      "emissivity",
      "frames",
      "interval_ms",
      "reflected_temp_c",
      "transmissivity",
    ]);
  });

  it("stores nothing for a POI without a type", () => {
    expect(poiRowTasks(doc({ sensorPlatformType: null, aim: [] }), [A2W_KIT]).has(ID)).toBe(false);
  });
});

describe("edits (TP §7)", () => {
  const poiOf = (d: MapDocument) => d.pois[0] as DocPoi;

  it("keeps only changed values", () => {
    let d = setTaskParam(doc({}), ID, "thermal", "emissivity", 0.85, slotOf("thermal"));
    expect(poiOf(d).tasks).toEqual(thermal({ emissivity: 0.85 }));
    d = setTaskParam(d, ID, "thermal", "frames", 5, slotOf("thermal"));
    d = setTaskParam(d, ID, "thermal", "emissivity", 0.95, slotOf("thermal"));
    expect(poiOf(d).tasks).toEqual(thermal({ frames: 5 }));
    d = resetTaskParam(d, ID, "thermal", "frames");
    expect(poiOf(d).tasks).toEqual({});
  });

  it("refuses a slot that doesn't capture or a parameter the action lacks", () => {
    const d = doc({ aim: [{ capture: ["acoustic"] }] });
    expect(() => setTaskParam(d, ID, "thermal", "frames", 2, slotOf("thermal"))).toThrow(
      EditRefused,
    );
    expect(() => setTaskParam(doc({}), ID, "thermal", "gain", 2, slotOf("thermal"))).toThrow(
      "Thermal has no setting 'gain'",
    );
  });

  it("removes settings when a capture is unticked, in the same undo step", () => {
    const start = doc({ tasks: thermal({ frames: 5 }) });
    const history = new History(start);
    const next = history.apply(setAim(start, ID, KIT, [{ capture: ["acoustic"] }]));
    expect(poiOf(next).tasks).toEqual({});
    expect(removedSlots(poiOf(start), poiOf(next))).toEqual(["thermal"]);
    expect(poiOf(history.undo()).tasks).toEqual(thermal({ frames: 5 }));
  });

  it("removes every setting when the aim is cleared or the kit changes", () => {
    const start = doc({ tasks: thermal({ frames: 5 }) });
    expect(poiOf(setAim(start, ID, null, [])).tasks).toEqual({});
    const other = setAim(
      start,
      ID,
      { id: "humanagi.a2w-inspection-kit", major: 2 },
      poiOf(start).aim,
    );
    expect(poiOf(other).tasks).toEqual({});
  });

  it("keeps settings when the aim changes but the slot still captures", () => {
    const start = doc({ tasks: thermal({ frames: 5 }) });
    expect(poiOf(setAim(start, ID, KIT, [{ capture: ["thermal"] }])).tasks).toEqual(
      thermal({ frames: 5 }),
    );
    const same = poiOf(start);
    expect(pruneTasks(same, KIT)).toBe(same);
  });
});

describe("paramLabel (TP §7)", () => {
  it("drops a unit word and upper-cases short abbreviations", () => {
    expect(paramLabel("reflected_temp_c", { unit: "degC" })).toBe("Reflected temp");
    expect(paramLabel("interval_ms", { unit: "ms" })).toBe("Interval");
    expect(paramLabel("duration_s", { unit: "s" })).toBe("Duration");
    expect(paramLabel("emissivity", {})).toBe("Emissivity");
    expect(paramLabel("roi", {})).toBe("ROI");
  });
});
