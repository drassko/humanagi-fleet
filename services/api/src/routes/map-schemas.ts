/**
 * JSON Schemas of the F-13 map routes (design §2, §10; plan P3). OpenAPI is
 * generated from them, so a change here is a contract change (rule 18).
 */
import { Type } from "typebox";
import { Timestamp, Uuid } from "./schemas.js";

/** The robot's file names, checked once at import so downloads need no quoting (§2). */
export const PCD_FILE_NAME = "^[A-Za-z0-9._-]{1,128}\\.pcd$";
export const GRAPH_FILE_NAME = "^[A-Za-z0-9._-]{1,128}\\.json$";
/** The route's body limit: a 4 MiB graph file is 5.33 MiB in base64, plus the other fields (§6). */
export const MAP_IMPORT_BODY_LIMIT = 6 * 1024 * 1024;

const Sha256Hex = Type.String({ pattern: "^[0-9a-f]{64}$" });
const NullableString = Type.Union([Type.Null(), Type.String()]);
const NullableUuid = Type.Union([Type.Null(), Uuid]);
const NullableInteger = Type.Union([Type.Null(), Type.Integer()]);
const NullableNumber = Type.Union([Type.Null(), Type.Number()]);

/** A refusal or a warning: a stable snake_case code, a sentence, and the nodes it names (§3). */
export const FindingSchema = Type.Object(
  {
    code: Type.String(),
    detail: Type.String(),
    nodes: Type.Optional(Type.Array(Type.Integer())),
  },
  { additionalProperties: false },
);

export const ImportParams = Type.Object(
  { siteId: Uuid, importId: Uuid },
  { additionalProperties: false },
);
export const VersionParams = Type.Object(
  { siteId: Uuid, number: Type.Integer({ minimum: 1, maximum: 2_147_483_647 }) },
  { additionalProperties: false },
);

export const CreateMapImportBody = Type.Object(
  {
    pcd: Type.Object(
      {
        fileName: Type.String({ pattern: PCD_FILE_NAME }),
        /** Bytes; at most MAP_MAX_PCD_BYTES, checked by the handler. */
        size: Type.Integer({ minimum: 1 }),
        sha256: Sha256Hex,
        /** POINTS from the file's header. */
        points: Type.Integer({ minimum: 1 }),
      },
      { additionalProperties: false },
    ),
    graph: Type.Object(
      {
        fileName: Type.String({ pattern: GRAPH_FILE_NAME }),
        /** The graph file, base64-encoded; at most 4 MiB decoded, checked by the handler. */
        fileBase64: Type.String({ minLength: 1, maxLength: MAP_IMPORT_BODY_LIMIT }),
      },
      { additionalProperties: false },
    ),
    /**
     * F-15a (Technical Plan §12): the counts the person confirmed will stay
     * behind on the replaced Map; needed when it has zones, notes or extra docks.
     */
    remapConfirmed: Type.Optional(
      Type.Object(
        {
          mapId: Uuid,
          zones: Type.Integer({ minimum: 0 }),
          docks: Type.Integer({ minimum: 0 }),
          notes: Type.Integer({ minimum: 0 }),
          // F-15b: the POIs that stay behind.
          pois: Type.Optional(Type.Integer({ minimum: 0 })),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

export const UploadLinkSchema = Type.Object(
  {
    url: Type.String(),
    method: Type.Literal("PUT"),
    headers: Type.Record(Type.String(), Type.String()),
  },
  { additionalProperties: false },
);

export const ImportStateName = Type.Union([
  Type.Literal("awaiting_upload"),
  Type.Literal("verifying"),
  Type.Literal("committed"),
  Type.Literal("failed"),
  Type.Literal("cancelled"),
  Type.Literal("expired"),
]);

export const CreatedImportSchema = Type.Object(
  {
    importId: Uuid,
    state: ImportStateName,
    /** Null when the point cloud is the current Map's base: nothing to upload. */
    upload: Type.Union([Type.Null(), UploadLinkSchema]),
    warnings: Type.Array(FindingSchema),
  },
  { additionalProperties: false },
);

export const ImportSchema = Type.Object(
  {
    importId: Uuid,
    state: ImportStateName,
    failureReason: NullableString,
    failureDetail: Type.Unknown(),
    versionNumber: NullableInteger,
  },
  { additionalProperties: false },
);

/** The answer to POST …/uploaded: the import's state after the call. */
export const UploadedSchema = Type.Object(
  { importId: Uuid, state: ImportStateName },
  { additionalProperties: false },
);

/** How a version came to be; F-15a adds `published`. */
export const VersionOrigin = Type.Union([
  Type.Literal("import"),
  Type.Literal("made_current"),
  Type.Literal("published"),
]);

/** F-15a: a validation finding stored on a published version (design §5). */
export const VersionFindingSchema = Type.Object(
  {
    rule: Type.String(),
    id: Type.String(),
    severity: Type.Union([
      Type.Literal("blocks"),
      Type.Literal("inheritable"),
      Type.Literal("warning"),
    ]),
    detail: Type.String(),
  },
  { additionalProperties: false },
);

export const MapListSchema = Type.Object(
  {
    currentMapId: NullableUuid,
    // F-14a: from currentFrom on, version `number` of Map `mapId` is current; oldest first.
    periods: Type.Array(
      Type.Object(
        { number: Type.Integer(), mapId: Uuid, currentFrom: Timestamp },
        { additionalProperties: false },
      ),
    ),
    maps: Type.Array(
      Type.Object(
        {
          id: Uuid,
          robotMapId: NullableUuid,
          robotGraphId: NullableUuid,
          replacedBy: NullableUuid,
          currentVersion: NullableInteger,
          versions: Type.Array(
            Type.Object(
              {
                number: Type.Integer(),
                origin: VersionOrigin,
                note: Type.Union([Type.String(), Type.Null()]),
                createdAt: Timestamp,
                createdBy: Uuid,
              },
              { additionalProperties: false },
            ),
          ),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

export const GraphHeaderSchema = Type.Object(
  {
    graphId: NullableUuid,
    graphName: NullableString,
    mapId: NullableUuid,
    mapName: NullableString,
    nextNodeId: NullableInteger,
  },
  { additionalProperties: false },
);

const EdgeRef = Type.Object(
  { a: Type.Integer(), b: Type.Integer() },
  { additionalProperties: false },
);

export const VersionSchema = Type.Object(
  {
    number: Type.Integer(),
    mapId: Uuid,
    origin: VersionOrigin,
    madeCurrentFrom: NullableInteger,
    graphHeader: GraphHeaderSchema,
    warnings: Type.Array(FindingSchema),
    /** F-15a: the planning assumptions the version was published with. */
    settings: Type.Object({ assumedRobotSpeedMps: Type.Number() }, { additionalProperties: false }),
    /** F-15a: the findings recorded at publish; null for imported versions. */
    findings: Type.Union([Type.Null(), Type.Array(VersionFindingSchema)]),
    base: Type.Object(
      {
        fileName: Type.String(),
        size: Type.Integer(),
        sha256: Sha256Hex,
        points: Type.Integer(),
      },
      { additionalProperties: false },
    ),
    /** The display grid (ADR-0049), or null until the worker has queued one. */
    grid: Type.Union([
      Type.Null(),
      Type.Object(
        {
          state: Type.Union([
            Type.Literal("pending"),
            Type.Literal("ready"),
            Type.Literal("failed"),
          ]),
          warnings: Type.Array(FindingSchema),
          /** A signed link to the PNG once ready; null otherwise or without object storage. */
          url: NullableString,
          width: NullableInteger,
          height: NullableInteger,
          resolutionM: NullableNumber,
          originX: NullableNumber,
          originY: NullableNumber,
          /** F-15a: a signed link to the ground index (design §4), or null while the grid has none. */
          groundUrl: NullableString,
        },
        { additionalProperties: false },
      ),
    ]),
    nodeCount: Type.Integer(),
    edgeCount: Type.Integer(),
    /** F-15b: the version's POIs. */
    poiCount: Type.Integer(),
    blindEdges: Type.Array(EdgeRef),
    speedEdges: Type.Array(
      Type.Object(
        { a: Type.Integer(), b: Type.Integer(), speed: Type.Number() },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

export const GraphSchema = Type.Object(
  {
    nodes: Type.Array(
      Type.Object(
        {
          id: Type.Integer(),
          name: NullableString,
          x: Type.Number(),
          y: Type.Number(),
          z: Type.Number(),
          heading: Type.Number(),
          qw: Type.Number(),
          qx: Type.Number(),
          qy: Type.Number(),
          qz: Type.Number(),
          neighbors: Type.Array(Type.Integer()),
          /** F-15a: an extra dock; node 0 is always the recovery home. */
          dock: Type.Boolean(),
          /** F-15a: who set the height: the robot, or the ground index on the platform. */
          zSource: Type.Union([Type.Literal("robot"), Type.Literal("ground_index")]),
        },
        { additionalProperties: false },
      ),
    ),
    edges: Type.Array(
      Type.Object(
        {
          a: Type.Integer(),
          b: Type.Integer(),
          lengthM: Type.Number(),
          blind: Type.Boolean(),
          speed: NullableNumber,
          /** F-15a: planning-only (F15a-D4). */
          direction: Type.Union([
            Type.Literal("both"),
            Type.Literal("a_to_b"),
            Type.Literal("b_to_a"),
          ]),
          costFactor: NullableNumber,
        },
        { additionalProperties: false },
      ),
    ),
    /** F-15a: the version's planning assumptions. */
    settings: Type.Object({ assumedRobotSpeedMps: Type.Number() }, { additionalProperties: false }),
    /** F-15a: the graph file's identity fields. */
    header: Type.Object(
      {
        mapId: NullableString,
        mapName: NullableString,
        graphId: NullableString,
        graphName: NullableString,
      },
      { additionalProperties: false },
    ),
    /** F-15a: the file's unknown top-level keys as [key, value] pairs in order; null until stored. */
    extraKeys: Type.Union([
      Type.Null(),
      // Pairs as two-item arrays: a tuple's `items` list isn't valid OpenAPI 3.1 for every tool.
      Type.Array(Type.Array(Type.Unknown(), { minItems: 2, maxItems: 2 })),
    ]),
  },
  { additionalProperties: false },
);

/** The answer to make-current: the new version's number (§5). */
export const MadeCurrentSchema = Type.Object(
  { number: Type.Integer({ minimum: 1 }) },
  { additionalProperties: false },
);

export const DownloadLinkSchema = Type.Object(
  { url: Type.String() },
  { additionalProperties: false },
);
