/** The measure tool (plan item 34): two clicks give the planar distance in metres. */
export interface Measure {
  from: [number, number] | null;
  to: [number, number] | null;
}

export function measureStep(m: Measure, x: number, y: number): Measure {
  if (m.from === null || m.to !== null) return { from: [x, y], to: null };
  return { from: m.from, to: [x, y] };
}

export function distanceOf(m: Measure): number | null {
  if (m.from === null || m.to === null) return null;
  return Math.hypot(m.to[0] - m.from[0], m.to[1] - m.from[1]);
}
