/**
 * The display grid as the console draws it (F-14a Technical Plan §7; plan item
 * 40; F-13 design §8). The stored PNG holds codes, not a picture: 0 free, 100
 * occupied, 255 unknown, row 0 at the top. The page fetches it once through its
 * signed link and keeps the codes; on a theme change it paints them again with
 * the theme's map colours, so a page open for hours never fetches an expired
 * link. A grid larger than the device's WebGL texture limit is downsampled by
 * an integer factor. deck.gl's loaders are never used (no URL reaches deck.gl),
 * so no worker is started.
 */
import type { Rgba } from "@humanagi/design-system";

export const GRID_FREE = 0;
export const GRID_OCCUPIED = 100;
export const GRID_UNKNOWN = 255;

/** One code per cell, row 0 at the top; `factor` cells of the stored grid per cell. */
export interface GridCodes {
  width: number;
  height: number;
  codes: Uint8Array;
  factor: number;
}

export interface GridColours {
  free: Rgba;
  obstacle: Rgba;
  unknown: Rgba;
}

/** Decodes PNG bytes to one code per cell (the red channel of the grey image). */
export type GridDecoder = (
  blob: Blob,
) => Promise<{ width: number; height: number; codes: Uint8Array }>;

/** The browser's decoder: createImageBitmap, then the pixels through a 2D canvas. */
export const browserDecode: GridDecoder = async (blob) => {
  const bitmap = await createImageBitmap(blob, { colorSpaceConversion: "none" });
  try {
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (ctx === null) throw new Error("no 2D canvas");
    ctx.drawImage(bitmap, 0, 0);
    const rgba = ctx.getImageData(0, 0, bitmap.width, bitmap.height).data;
    const codes = new Uint8Array(bitmap.width * bitmap.height);
    for (let i = 0; i < codes.length; i += 1) codes[i] = rgba[i * 4] ?? GRID_UNKNOWN;
    return { width: bitmap.width, height: bitmap.height, codes };
  } finally {
    bitmap.close();
  }
};

/** Fetches the grid once and keeps its codes. */
export async function fetchGrid(
  url: string,
  deps: { fetch?: typeof fetch; decode?: GridDecoder } = {},
): Promise<GridCodes> {
  const response = await (deps.fetch ?? fetch)(url);
  if (!response.ok) throw new Error(`grid image: HTTP ${response.status}`);
  const decoded = await (deps.decode ?? browserDecode)(await response.blob());
  return { ...decoded, factor: 1 };
}

/**
 * The grid shrunk by the smallest integer factor that fits `maxSize` cells a
 * side. A block holding any occupied cell is occupied (an obstacle never
 * vanishes), else free if it holds a free cell, else unknown.
 */
export function downsample(grid: GridCodes, maxSize: number): GridCodes {
  const factor = Math.ceil(Math.max(grid.width, grid.height) / maxSize);
  if (factor <= 1) return grid;
  const width = Math.ceil(grid.width / factor);
  const height = Math.ceil(grid.height / factor);
  const codes = new Uint8Array(width * height).fill(GRID_UNKNOWN);
  for (let y = 0; y < grid.height; y += 1) {
    const row = Math.floor(y / factor) * width;
    for (let x = 0; x < grid.width; x += 1) {
      const v = grid.codes[y * grid.width + x];
      const i = row + Math.floor(x / factor);
      if (v === GRID_OCCUPIED) codes[i] = GRID_OCCUPIED;
      else if (v === GRID_FREE && codes[i] !== GRID_OCCUPIED) codes[i] = GRID_FREE;
    }
  }
  return { width, height, codes, factor: grid.factor * factor };
}

/** The grid's RGBA pixels in the theme's map colours (row 0 at the top). */
export function paintGrid(grid: GridCodes, colours: GridColours): Uint8ClampedArray<ArrayBuffer> {
  const out = new Uint8ClampedArray(new ArrayBuffer(grid.width * grid.height * 4));
  for (let i = 0; i < grid.codes.length; i += 1) {
    const v = grid.codes[i];
    out.set(
      v === GRID_FREE ? colours.free : v === GRID_OCCUPIED ? colours.obstacle : colours.unknown,
      i * 4,
    );
  }
  return out;
}
