/**
 * The ground index (F-15a design §4, F15a-D23, R11; plan items 2 and 13),
 * read in the editor. The publish job checks the same rule in Python.
 *
 * Layout, little-endian: header `HFGI`, u16 format (1), u16 algorithm,
 * f64 origin x, f64 origin y, f32 cell size, f32 sensor height, u32 width,
 * u32 height (40 bytes); then width × height u32 offsets, row-major from the
 * minimum x, y corner (0 = no levels; a byte position from the start); then
 * records `u8 count, f32 heights[count]`.
 */

/** A node is on ground when its cell or one of its 8 neighbours has a level this close. */
export const ON_GROUND_M = 0.3;
/** Levels within this of the estimate are offered for the person to choose from. */
export const CANDIDATE_M = 3;

export type HeightChoice =
  { kind: "single"; z: number } | { kind: "choose"; candidates: number[] } | { kind: "none" };

export interface GroundIndex {
  originX: number;
  originY: number;
  cellM: number;
  sensorHeightM: number;
  width: number;
  height: number;
  algo: number;
  /** Ground heights (not node heights) in the cell under (x, y), sorted. */
  levelsAt(x: number, y: number): number[];
  /**
   * The z for a node added or moved at (x, y), from an estimate (the nearest
   * node's z): the cell's level nearest the estimate plus the robot height; or
   * the candidate node heights when the cell has more than one level within
   * 3 m of the estimate; or no ground.
   */
  heightFor(x: number, y: number, estimate: number): HeightChoice;
  /** Whether a node at (x, y, z) stands on scanned ground (design §4). */
  onGround(x: number, y: number, z: number): boolean;
}

export function readGroundIndex(buffer: ArrayBuffer): GroundIndex {
  const view = new DataView(buffer);
  if (buffer.byteLength < 40) throw new Error("the ground index is shorter than its header");
  const magic = String.fromCharCode(
    view.getUint8(0),
    view.getUint8(1),
    view.getUint8(2),
    view.getUint8(3),
  );
  const format = view.getUint16(4, true);
  if (magic !== "HFGI" || format !== 1) throw new Error("not a ground index (format 1)");
  const algo = view.getUint16(6, true);
  const originX = view.getFloat64(8, true);
  const originY = view.getFloat64(16, true);
  const cellM = view.getFloat32(24, true);
  const sensorHeightM = view.getFloat32(28, true);
  const width = view.getUint32(32, true);
  const height = view.getUint32(36, true);
  if (buffer.byteLength < 40 + 4 * width * height) throw new Error("the ground index is cut short");

  const cell = (col: number, row: number): number[] => {
    if (col < 0 || row < 0 || col >= width || row >= height) return [];
    const offset = view.getUint32(40 + 4 * (row * width + col), true);
    if (offset === 0) return [];
    const count = view.getUint8(offset);
    const out: number[] = [];
    for (let i = 0; i < count; i++) out.push(view.getFloat32(offset + 1 + 4 * i, true));
    return out;
  };
  const colOf = (x: number) => Math.floor((x - originX) / cellM);
  const rowOf = (y: number) => Math.floor((y - originY) / cellM);

  return {
    originX,
    originY,
    cellM,
    sensorHeightM,
    width,
    height,
    algo,
    levelsAt: (x, y) => cell(colOf(x), rowOf(y)),
    heightFor(x, y, estimate) {
      const levels = cell(colOf(x), rowOf(y));
      if (levels.length === 0) return { kind: "none" };
      const ground = estimate - sensorHeightM;
      const near = levels
        .filter((l) => Math.abs(l - ground) <= CANDIDATE_M)
        .sort((p, q) => Math.abs(p - ground) - Math.abs(q - ground));
      if (near.length > 1)
        return { kind: "choose", candidates: near.map((l) => l + sensorHeightM) };
      const nearest =
        near[0] ?? [...levels].sort((p, q) => Math.abs(p - ground) - Math.abs(q - ground))[0];
      return { kind: "single", z: (nearest as number) + sensorHeightM };
    },
    onGround(x, y, z) {
      const ground = z - sensorHeightM;
      const c = colOf(x);
      const r = rowOf(y);
      for (let dc = -1; dc <= 1; dc++) {
        for (let dr = -1; dr <= 1; dr++) {
          if (cell(c + dc, r + dr).some((l) => Math.abs(l - ground) <= ON_GROUND_M)) return true;
        }
      }
      return false;
    },
  };
}
