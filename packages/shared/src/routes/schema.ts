/**
 * The route planning contract, v1 (F-16 TP §6 field table; plan item 9): the
 * request, the result, the leg lookup and the plan row, as JSON Schema
 * objects. This module is the source: `schema.test.ts` writes the JSON files
 * and `validators.gen.ts` from it (gen:routes), and `api`'s route schemas
 * import it. Every object rejects extra properties; later fields are additive.
 */

const uuid = {
  type: "string",
  pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
} as const;
const nodeId = { type: "integer", minimum: 0 } as const;
const num = { type: "number" } as const;

/** Request errors `api` answers as problem types (TP §8 endpoint table). */
export const ROUTE_PROBLEM_TYPES = [
  "route-tables-pending",
  "graph-too-large",
  "route-tables-failed",
  "unknown-node",
  "unknown-robot-model",
  "poi-not-in-version",
  "duplicate-stop",
  "pair-not-in-stops",
  "order-has-cycle",
  "too-many-pending-plans",
  "planning-busy",
  // F-17b TP §6.
  "invalid-via",
  "via-without-lock",
  "pairs-with-locks",
] as const;

/** Reason codes in results and rows (TP §6). */
export const DROP_REASONS = [
  "unreachable_from_start",
  "no_way_to_end",
  "unreachable_in_order",
  "node_not_in_version",
  // F-17b TP §5: every member of a locked chain the plan left out.
  "chain_dropped",
] as const;
/** F-17b TP §5 step 2: why a chain was left out (`chain_dropped` detail `cause`). */
export const CHAIN_CAUSES = [
  "unreachable_from_start",
  "no_way_to_end",
  "unreachable_in_order",
  "node_not_in_version",
  "via_unreachable",
] as const;
export const INFEASIBLE_REASONS = ["no_home", "no_reachable_stops", "graph_too_large"] as const;
export const FAILED_REASONS = [
  "superseded",
  "bad_input",
  "tables_failed",
  "engine_error",
  "timeout",
  "internal_error",
  "busy",
  "worker_lost",
  "job_missing",
  // F-17b TP §6: only in the plan read, never stored.
  "engine_outdated",
] as const;
export const BAD_INPUT_CODES = ["version_changed", "poi_moved", "pairs_with_locks"] as const;

/** F-17b TP §2: at most this many via-points on one leg. */
export const MAX_VIA = 8;
const via = { type: "array", maxItems: MAX_VIA, items: nodeId } as const;
export const WARNING_CODES = ["blind_edges", "one_way_guidance", "order_pair_released"] as const;
export const CAVEATS = [
  "travel_time_only",
  "energy_profile_unconfirmed",
  "capture_duration_unknown",
  "navigate_turns_not_estimated",
] as const;

const warning = {
  type: "object",
  additionalProperties: false,
  required: ["code", "objects", "message"],
  properties: {
    code: { enum: [...WARNING_CODES] },
    objects: { type: "object" },
    message: { type: "string" },
  },
} as const;

const hop = {
  type: "object",
  additionalProperties: false,
  required: ["a", "b", "lengthM", "speedMps", "speedSource", "blind", "timeS"],
  properties: {
    a: nodeId,
    b: nodeId,
    lengthM: num,
    speedMps: num,
    speedSource: { enum: ["edge_setting", "assumed"] },
    blind: { type: "boolean" },
    timeS: num,
  },
} as const;

const caveats = { type: "array", items: { enum: [...CAVEATS] } } as const;

export const routePlanRequestSchema = {
  $id: "humanagi.route-plan-request.v1",
  type: "object",
  additionalProperties: false,
  required: ["mapVersion", "robotModel", "stops", "order"],
  properties: {
    mapVersion: { type: "integer", minimum: 1 },
    robotModel: { type: "string", minLength: 1, maxLength: 16 },
    stops: {
      type: "array",
      minItems: 1,
      maxItems: 200,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["poiId"],
        properties: { poiId: uuid, locked: { type: "boolean" }, via },
      },
    },
    start: {
      type: "object",
      additionalProperties: false,
      required: ["nodeId"],
      properties: { nodeId },
    },
    end: {
      type: "object",
      additionalProperties: false,
      required: ["nodeId"],
      properties: { nodeId, locked: { type: "boolean" }, via },
    },
    order: {
      type: "object",
      additionalProperties: false,
      required: ["kind"],
      properties: {
        kind: { enum: ["free", "fixed", "partial"] },
        pairs: {
          type: "array",
          maxItems: 400,
          items: { type: "array", minItems: 2, maxItems: 2, items: uuid },
        },
      },
    },
    planningSpace: { const: "graph" },
  },
} as const;

export const routePlanResultSchema = {
  $id: "humanagi.route-plan-result.v1",
  type: "object",
  additionalProperties: false,
  required: [
    "outcome",
    "planningSpace",
    "version",
    "robotModel",
    "engine",
    "stops",
    "legs",
    "totals",
    "dropped",
    "warnings",
  ],
  properties: {
    outcome: { enum: ["ok", "ok_with_warnings", "infeasible"] },
    planningSpace: { const: "graph" },
    version: {
      type: "object",
      additionalProperties: false,
      required: ["number", "id"],
      properties: { number: { type: "integer" }, id: { type: "string" } },
    },
    robotModel: { type: "string" },
    engine: {
      type: "object",
      additionalProperties: false,
      required: ["version", "solver", "limitFired", "solveMs", "params"],
      properties: {
        version: { type: "integer" },
        solver: { enum: ["exact", "ortools", "fixed", "none"] },
        limitFired: { enum: ["solutions", "time", null] },
        solveMs: { type: "integer" },
        chains: { type: "boolean" },
        params: {
          type: "object",
          additionalProperties: false,
          required: [
            "hopOverheadS",
            "navigateOverheadS",
            "blindFactor",
            "solutionLimit",
            "timeLimitS",
          ],
          properties: {
            hopOverheadS: num,
            navigateOverheadS: num,
            blindFactor: num,
            solutionLimit: { type: "integer" },
            timeLimitS: { type: ["number", "null"] },
          },
        },
      },
    },
    stops: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["kind", "poiId", "nodeId", "arrivalS"],
        properties: {
          kind: { enum: ["start", "poi", "end"] },
          poiId: { type: ["string", "null"] },
          nodeId,
          arrivalS: num,
          locked: { type: "boolean" },
          via,
        },
      },
    },
    legs: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "from",
          "to",
          "nodes",
          "anchors",
          "hops",
          "lengthM",
          "timeS",
          "anchorCount",
          "warnings",
        ],
        properties: {
          from: { type: "integer" },
          to: { type: "integer" },
          nodes: { type: "array", items: nodeId },
          anchors: { type: "array", items: nodeId },
          hops: { type: "array", items: hop },
          lengthM: num,
          timeS: num,
          anchorCount: { type: "integer" },
          warnings: { type: "array", items: warning },
        },
      },
    },
    totals: {
      type: "object",
      additionalProperties: false,
      required: ["lengthM", "travelTimeS", "anchorCount", "energy", "dwellS", "caveats"],
      properties: {
        lengthM: num,
        travelTimeS: num,
        anchorCount: { type: "integer" },
        energy: { type: "null" },
        dwellS: { type: "null" },
        caveats,
      },
    },
    dropped: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["poiId", "nodeId", "reason", "detail", "message"],
        properties: {
          poiId: { type: ["string", "null"] },
          nodeId,
          reason: { enum: [...DROP_REASONS] },
          detail: { type: "object" },
          message: { type: "string" },
        },
        // F-17b TP §5 step 2: a chain left out names its cause, the node and whether it is a via.
        if: { properties: { reason: { const: "chain_dropped" } } },
        then: {
          properties: {
            detail: {
              type: "object",
              additionalProperties: false,
              required: ["cause", "node", "via"],
              properties: {
                cause: { enum: [...CHAIN_CAUSES] },
                node: nodeId,
                via: { type: "boolean" },
              },
            },
          },
        },
      },
    },
    warnings: { type: "array", items: warning },
  },
} as const;

export const routeLegSchema = {
  $id: "humanagi.route-leg.v1",
  type: "object",
  additionalProperties: false,
  required: ["nodes", "anchors", "hops", "lengthM", "timeS", "anchorCount", "warnings", "caveats"],
  properties: {
    nodes: { type: "array", items: nodeId },
    anchors: { type: "array", items: nodeId },
    hops: { type: "array", items: hop },
    lengthM: num,
    timeS: num,
    anchorCount: { type: "integer" },
    warnings: { type: "array", items: warning },
    reason: { const: "unreachable" },
    caveats,
  },
} as const;

export const routePlanRowSchema = {
  $id: "humanagi.route-plan-row.v1",
  type: "object",
  additionalProperties: false,
  required: [
    "id",
    "siteId",
    "mapId",
    "versionId",
    "robotModel",
    "state",
    "reason",
    "detail",
    "request",
    "result",
    "requestedBy",
    "requestedAt",
    "finishedAt",
  ],
  properties: {
    id: uuid,
    siteId: uuid,
    mapId: uuid,
    versionId: uuid,
    robotModel: { type: "string" },
    state: { enum: ["pending", "ok", "ok_with_warnings", "infeasible", "failed"] },
    reason: { type: ["string", "null"] },
    detail: {
      oneOf: [
        { type: "null" },
        {
          type: "object",
          additionalProperties: false,
          required: ["code"],
          properties: { code: { enum: [...BAD_INPUT_CODES] } },
        },
      ],
    },
    request: { type: "object" },
    result: { type: ["object", "null"] },
    requestedBy: {
      type: "object",
      additionalProperties: false,
      required: ["personId", "name"],
      properties: { personId: uuid, name: { type: ["string", "null"] } },
    },
    requestedAt: { type: "string" },
    finishedAt: { type: ["string", "null"] },
  },
} as const;

/** F-17a: the validity states (TP §3). The first two are stored; the rest are worked out. */
export const VALIDITY_STATES = [
  "valid",
  "needs_replan",
  "evaluating",
  "tables_unavailable",
  "map_replaced",
  "no_map",
] as const;
/** F-17a: why a stored answer is `needs_replan` (TP §2). */
export const VALIDITY_REASONS = [
  "leg_changed",
  "hop_missing",
  "hop_blind_changed",
  "poi_missing",
  "poi_moved",
  "stop_missing",
  "dock_not_dock",
] as const;
/** F-17a: the publish and findings rules (TP §5). */
export const ROUTE_FINDING_RULES = [
  "route_no_stops",
  "route_poi_repeated",
  "route_poi_missing",
  "route_dock_missing",
  "route_dock_not_dock",
  "route_robot_model_unknown",
  "route_leg_unreachable",
  "route_legs_changed",
  // F-17b TP §7.
  "route_via_missing",
  "route_via_invalid",
  "route_via_other_map",
  "route_blind_hops",
  "route_one_way",
  "route_closures_not_checked",
  "route_battery_not_checked",
  "route_capture_time_unknown",
] as const;

/** F-17a: one stored leg, as `legOf` computes it on the server (TP §2). */
const storedLeg = {
  type: "object",
  additionalProperties: false,
  required: ["from", "to", "nodes", "anchors", "hops", "lengthM", "timeS"],
  properties: {
    from: nodeId,
    to: nodeId,
    nodes: { type: "array", items: nodeId },
    anchors: { type: "array", items: nodeId },
    hops: { type: "array", items: hop },
    lengthM: num,
    timeS: num,
  },
} as const;

/** F-17a: the route draft's working document (TP §2). */
export const routeDraftSchema = {
  $id: "humanagi.route-draft.v1",
  type: "object",
  additionalProperties: false,
  required: ["robotModel", "startNode", "endNode", "stops", "plan", "legs"],
  properties: {
    robotModel: { type: ["string", "null"], maxLength: 16 },
    startNode: { type: ["integer", "null"], minimum: 0 },
    endNode: { type: ["integer", "null"], minimum: 0 },
    stops: {
      type: "array",
      maxItems: 200,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["poiId"],
        properties: { poiId: uuid, locked: { type: "boolean" }, via },
      },
    },
    // F-17b TP §2: the leg into the end dock, and the Map the via-points were chosen on.
    endLocked: { type: "boolean" },
    endVia: via,
    // A type list, not oneOf: api's Ajv coerces types, and null would be coerced into the uuid branch.
    viaMapId: { type: ["string", "null"], pattern: uuid.pattern },
    plan: {
      oneOf: [
        { type: "null" },
        {
          type: "object",
          additionalProperties: false,
          required: ["planId", "result"],
          properties: { planId: uuid, result: { type: "object" } },
        },
      ],
    },
    legs: {
      type: "object",
      additionalProperties: false,
      required: ["versionNumber", "items"],
      properties: {
        versionNumber: { type: ["integer", "null"], minimum: 1 },
        items: { type: "array", maxItems: 201, items: storedLeg },
      },
    },
  },
} as const;

const validityReason = {
  type: "object",
  additionalProperties: false,
  required: ["code"],
  properties: {
    code: { enum: [...VALIDITY_REASONS] },
    leg: { type: "integer", minimum: 0 },
    node: nodeId,
    a: nodeId,
    b: nodeId,
    poiId: uuid,
    nodeBefore: nodeId,
    nodeAfter: nodeId,
  },
} as const;

const validityNote = {
  type: "object",
  additionalProperties: false,
  required: ["code", "hops", "timeBefore", "timeAfter"],
  properties: {
    code: { const: "speed_changed" },
    hops: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["leg", "a", "b", "speedBefore", "speedAfter"],
        properties: {
          leg: { type: "integer", minimum: 0 },
          a: nodeId,
          b: nodeId,
          speedBefore: num,
          speedAfter: num,
        },
      },
    },
    timeBefore: num,
    timeAfter: num,
  },
} as const;

/** F-17a: a validity answer for one route version on one map version (TP §3). */
export const routeValiditySchema = {
  $id: "humanagi.route-validity.v1",
  type: "object",
  additionalProperties: false,
  required: ["state", "mapVersion", "engineVersion", "reasons", "notes", "timeS", "checkedAt"],
  properties: {
    state: { enum: [...VALIDITY_STATES] },
    mapVersion: { type: ["integer", "null"] },
    engineVersion: { type: "integer" },
    reasons: { type: "array", items: validityReason },
    notes: { type: "array", items: validityNote },
    timeS: { type: ["number", "null"] },
    checkedAt: { type: ["string", "null"] },
    detail: { type: "string" },
  },
} as const;

/** F-17a: a published route version (TP §2). */
export const routeVersionSchema = {
  $id: "humanagi.route-version.v1",
  type: "object",
  additionalProperties: false,
  required: [
    "id",
    "routeId",
    "number",
    "mapVersion",
    "engineVersion",
    "robotModel",
    "startNode",
    "endNode",
    "stops",
    "endLocked",
    "endVia",
    "mapId",
    "legs",
    "lengthM",
    "timeS",
    "planId",
    "note",
    "publishedBy",
    "publishedAt",
  ],
  properties: {
    id: uuid,
    routeId: uuid,
    number: { type: "integer", minimum: 1 },
    mapVersion: { type: "integer", minimum: 1 },
    engineVersion: { type: "integer" },
    robotModel: { type: "string" },
    startNode: nodeId,
    endNode: nodeId,
    stops: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["poiId", "nodeId"],
        properties: { poiId: uuid, nodeId, locked: { type: "boolean" }, via },
      },
    },
    endLocked: { type: "boolean" },
    endVia: via,
    mapId: uuid,
    legs: { type: "array", items: storedLeg },
    lengthM: num,
    timeS: num,
    planId: { type: ["string", "null"] },
    note: { type: ["string", "null"] },
    publishedBy: {
      type: "object",
      additionalProperties: false,
      required: ["personId", "name"],
      properties: { personId: uuid, name: { type: ["string", "null"] } },
    },
    publishedAt: { type: "string" },
    validity: routeValiditySchema,
  },
} as const;

export const ROUTE_SCHEMAS = {
  "route-plan-request": routePlanRequestSchema,
  "route-plan-result": routePlanResultSchema,
  "route-leg": routeLegSchema,
  "route-draft": routeDraftSchema,
  "route-validity": routeValiditySchema,
  "route-version": routeVersionSchema,
} as const;
