/**
 * The map views' fit and WebGL probe (F-14a; moved here from MapView.tsx in
 * F-15a so the map editor's canvas can share them without pulling the live
 * map's view out of its lazy chunk).
 */
import type { OrthographicViewState } from "@deck.gl/core";

export type Bounds = [number, number, number, number];

export interface WebGLProbe {
  webgl2: boolean;
  maxTextureSize: number;
}

/** Whether the device can draw the map, and its largest texture side. */
export function probeWebGL2(): WebGLProbe {
  const gl = document.createElement("canvas").getContext("webgl2");
  if (gl === null) return { webgl2: false, maxTextureSize: 0 };
  const max = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
  gl.getExtension("WEBGL_lose_context")?.loseContext();
  return { webgl2: true, maxTextureSize: max };
}

/** The map is drawn with a margin of this many pixels around what it fits. */
const FIT_MARGIN_PX = 32;

/** The view state that fits `bounds` (minX, minY, maxX, maxY) into a box of `width` × `height` px. */
export function fitView(bounds: Bounds, width: number, height: number): OrthographicViewState {
  const [minX, minY, maxX, maxY] = bounds;
  const w = Math.max(maxX - minX, 1);
  const h = Math.max(maxY - minY, 1);
  const scale = Math.min(
    Math.max(width - 2 * FIT_MARGIN_PX, 1) / w,
    Math.max(height - 2 * FIT_MARGIN_PX, 1) / h,
  );
  return { target: [(minX + maxX) / 2, (minY + maxY) / 2, 0], zoom: Math.log2(scale) };
}
