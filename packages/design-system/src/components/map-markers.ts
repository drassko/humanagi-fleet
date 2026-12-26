/**
 * MapMarkers as a style specification (MapMarkers.md; F-14a Technical Plan §9).
 * deck.gl draws in WebGL, where Tailwind classes don't reach, so this module
 * gives the map view the marker's shape in screen pixels and the CSS variables
 * of its colours, and resolves those to RGBA for the current theme.
 * MapMarkerSwatch draws the same shape as SVG. Reserved colours come only from
 * `mapMarkerTone` (rule 22); the variable is derived from the class.
 */
import {
  mapMarkerErrorRing,
  mapMarkerTone,
  mapZoneTone,
  type RobotStatus,
} from "../reserved/tones";

/** A colour as deck.gl takes it: red, green, blue, alpha, each 0–255. */
export type Rgba = [number, number, number, number];

export interface MarkerState {
  /** The robot is selected: a 2 px accent ring. */
  selected?: boolean;
  /** Drawn at the last known pose with the Offline treatment, whatever `status` says. */
  offline?: boolean;
  /** An extra ring in status-error (also for an offline robot whose last state was an error). */
  error?: boolean;
}

export interface MarkerRing {
  /** Centre line of the ring, in px from the marker's centre. */
  radius: number;
  width: number;
  /** The CSS variable of its colour (resolve with readMapColours). */
  colourVar: string;
  /** The SVG class of its colour (MapMarkerSwatch). */
  strokeClass: string;
  /** Error: the ring pulses where motion is allowed (CLAUDE.md §20.4). */
  pulse: boolean;
}

export interface RobotMarkerStyle {
  /** The circle's radius: a 20 px marker (MapMarkers.md). */
  radius: number;
  /** The status colour's CSS variable and classes. */
  colourVar: string;
  fillClass: string;
  strokeClass: string;
  /** Hollow markers (Offline dashed, Maintenance solid) are an outline of `outlineWidth`. */
  hollow: null | "dashed" | "solid";
  outlineWidth: number;
  /** Dash and gap in px for a dashed outline; null when solid. */
  dash: [number, number] | null;
  /**
   * The heading wedge in the status colour, drawn over the rings: its base
   * inside the circle, its tip `length` px beyond the circle's edge, which is
   * always 6 px past the outermost ring. Null on hollow markers.
   */
  wedge: { length: number; halfWidth: number } | null;
  /** Rings outside the circle, inner first: the error ring, then the selected ring. */
  rings: MarkerRing[];
  /**
   * A disk in map-free under the marker, 2 px wider than its outermost ring, and
   * a 2 px map-free edge around the wedge: the marker always sits on free-space
   * colour, so it stays visible over obstacle cells (no status colour reaches
   * 3:1 against map-obstacle; map-free does).
   */
  halo: {
    radius: number;
    width: number;
    colourVar: string;
    fillClass: string;
    strokeClass: string;
  };
}

const RADIUS = 10;
const RING_WIDTH = 2;
const RING_GAP = 1;
const HALO_WIDTH = 2;
/** How far the wedge's tip reaches past the outermost ring. */
const WEDGE_REACH = 6;

/** `fill-hf-NAME` or `stroke-hf-NAME` → `--NAME`: the token behind a theme class. */
export function classVar(className: string): string {
  const m = /^(?:fill|stroke|bg|text|border)-hf-([a-z0-9-]+)$/.exec(className);
  if (m?.[1] === undefined) throw new Error(`Not a theme colour class: ${className}`);
  return `--${m[1]}`;
}

/** The shape and colours of a robot marker (MapMarkers.md, CLAUDE.md §20.4, §20.7). */
export function robotMarker(status: RobotStatus, state: MarkerState = {}): RobotMarkerStyle {
  const tone = mapMarkerTone[state.offline === true ? "offline" : status];
  const rings: MarkerRing[] = [];
  let outer = RADIUS;
  if (state.error === true || status === "error") {
    outer += RING_GAP + RING_WIDTH / 2;
    rings.push({
      radius: outer,
      width: RING_WIDTH,
      colourVar: classVar(mapMarkerErrorRing),
      strokeClass: mapMarkerErrorRing,
      pulse: true,
    });
    outer += RING_WIDTH / 2;
  }
  if (state.selected === true) {
    outer += RING_GAP + RING_WIDTH / 2;
    rings.push({
      radius: outer,
      width: RING_WIDTH,
      colourVar: "--accent",
      strokeClass: "stroke-hf-accent",
      pulse: false,
    });
    outer += RING_WIDTH / 2;
  }
  return {
    radius: RADIUS,
    colourVar: classVar(tone.fillClass),
    fillClass: tone.fillClass,
    strokeClass: tone.strokeClass,
    hollow: tone.hollow ? (tone.dashed ? "dashed" : "solid") : null,
    outlineWidth: RING_WIDTH,
    dash: tone.hollow && tone.dashed ? [3, 2] : null,
    wedge: tone.hollow ? null : { length: outer - RADIUS + WEDGE_REACH, halfWidth: 5 },
    rings,
    halo: {
      radius: outer + HALO_WIDTH,
      width: HALO_WIDTH,
      colourVar: "--map-free",
      fillClass: "fill-hf-map-free",
      strokeClass: "stroke-hf-map-free",
    },
  };
}

/** The last-hour path (MapMarkers.md): 2 px text-muted; the selected robot's in accent. */
export const mapPathStyle = {
  width: 2,
  colourVar: "--text-muted",
  selectedColourVar: "--accent",
} as const;

export interface MapColours {
  /** Each status's marker colour. */
  status: Record<RobotStatus, Rgba>;
  errorRing: Rgba;
  accent: Rgba;
  /** The halo and free space. */
  free: Rgba;
  unknown: Rgba;
  obstacle: Rgba;
  path: Rgba;
  pathSelected: Rgba;
  /** F-15a: the editor's and the live map's zones (mapZoneTone), docks and notes. */
  zones: {
    noGoFill: Rgba;
    noGoOutline: Rgba;
    wall: Rgba;
    speedFill: Rgba;
    speedOutline: Rgba;
  };
  /** F-15a: docks and notes, in the neutral secondary text colour (never a status colour). */
  neutral: Rgba;
}

/** Parses a computed colour: #rgb, #rrggbb, #rrggbbaa, rgb() or rgba(). Null if it can't. */
export function parseColour(value: string): Rgba | null {
  const v = value.trim();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(v)?.[1];
  if (hex !== undefined) {
    const full = hex.length === 3 ? [...hex].map((c) => c + c).join("") : hex;
    const n = (i: number) => parseInt(full.slice(i, i + 2), 16);
    return [n(0), n(2), n(4), full.length === 8 ? n(6) : 255];
  }
  const rgb =
    /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i.exec(v);
  if (rgb === null) return null;
  const [r, g, b, a] = [rgb[1], rgb[2], rgb[3], rgb[4]];
  const alpha =
    a === undefined
      ? 255
      : a.endsWith("%")
        ? Math.round((parseFloat(a) / 100) * 255)
        : Math.round(parseFloat(a) * 255);
  return [Math.round(Number(r)), Math.round(Number(g)), Math.round(Number(b)), alpha];
}

/** A colour the browser understands but parseColour doesn't (color-mix, named), through a 1×1 canvas. */
function canvasColour(value: string): Rgba | null {
  if (typeof document === "undefined") return null;
  const ctx = document.createElement("canvas").getContext("2d");
  if (ctx === null) return null;
  ctx.fillStyle = value;
  ctx.fillRect(0, 0, 1, 1);
  const d = ctx.getImageData(0, 0, 1, 1).data;
  return [d[0] ?? 0, d[1] ?? 0, d[2] ?? 0, d[3] ?? 0];
}

/**
 * The map's colours for the theme `element` is in, as RGBA. Read again after a
 * theme change: nothing here is cached.
 */
export function readMapColours(element: Element): MapColours {
  const style = getComputedStyle(element);
  const read = (name: string): Rgba => {
    const raw = style.getPropertyValue(name).trim();
    const c = parseColour(raw) ?? canvasColour(raw);
    if (c === null) throw new Error(`No colour for ${name} ("${raw}")`);
    return c;
  };
  const status = Object.fromEntries(
    (Object.keys(mapMarkerTone) as RobotStatus[]).map((s) => [
      s,
      read(classVar(mapMarkerTone[s].fillClass)),
    ]),
  ) as Record<RobotStatus, Rgba>;
  return {
    status,
    errorRing: read(classVar(mapMarkerErrorRing)),
    accent: read("--accent"),
    free: read("--map-free"),
    unknown: read("--map-unknown"),
    obstacle: read("--map-obstacle"),
    path: read(mapPathStyle.colourVar),
    pathSelected: read(mapPathStyle.selectedColourVar),
    zones: {
      noGoFill: read(classVar(mapZoneTone.noGo.fillClass)),
      noGoOutline: read(classVar(mapZoneTone.noGo.strokeClass)),
      wall: read(classVar(mapZoneTone.wall.strokeClass)),
      // The 12 % tint of the guideline, as RGBA alpha.
      speedFill: withAlpha(read(classVar(mapZoneTone.speed.strokeClass)), 31),
      speedOutline: read(classVar(mapZoneTone.speed.strokeClass)),
    },
    neutral: read("--text-secondary"),
  };
}

const withAlpha = (c: Rgba, a: number): Rgba => [c[0], c[1], c[2], a];
