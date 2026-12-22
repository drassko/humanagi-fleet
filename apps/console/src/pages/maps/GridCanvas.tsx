import { useEffect, useRef, useState } from "react";
import { useTheme } from "../../shell/ThemeProvider";

/** The stored grid's cell values (F-13 design §8): an 8-bit greyscale PNG. */
export const GRID_FREE = 0;
export const GRID_OCCUPIED = 100;

type Rgb = [number, number, number];

/** A CSS colour as the canvas paints it: resolves any token value to RGB. */
function rgbOf(value: string): Rgb {
  const c = document.createElement("canvas");
  c.width = 1;
  c.height = 1;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  if (ctx === null) return [0, 0, 0];
  ctx.fillStyle = value;
  ctx.fillRect(0, 0, 1, 1);
  const [r = 0, g = 0, b = 0] = ctx.getImageData(0, 0, 1, 1).data;
  return [r, g, b];
}

/** The theme's map colours (design system §20.7: map-free, map-obstacle, map-unknown). */
export function mapColours(): { free: Rgb; obstacle: Rgb; unknown: Rgb } {
  const style = getComputedStyle(document.documentElement);
  const token = (name: string) => rgbOf(style.getPropertyValue(name).trim());
  return {
    free: token("--map-free"),
    obstacle: token("--map-obstacle"),
    unknown: token("--map-unknown"),
  };
}

/**
 * The display grid in the theme's map colours. The stored PNG holds codes
 * (0 free, 100 occupied, 255 unknown), not a picture, so it is never shown as
 * it is: each cell is painted with its map token and repainted when the theme
 * changes (rule 23: a screen is entirely one theme).
 */
export function GridCanvas({ url, label }: { url: string; label: string }) {
  const { theme } = useTheme();
  const canvas = useRef<HTMLCanvasElement>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const image = new Image();
    image.onload = () => {
      const target = canvas.current;
      if (cancelled || target === null) return;
      target.width = image.naturalWidth;
      target.height = image.naturalHeight;
      const ctx = target.getContext("2d");
      if (ctx === null) return;
      ctx.drawImage(image, 0, 0);
      const cells = ctx.getImageData(0, 0, target.width, target.height);
      const { free, obstacle, unknown } = mapColours();
      const d = cells.data;
      for (let i = 0; i < d.length; i += 4) {
        const v = d[i];
        const [r, g, b] = v === GRID_FREE ? free : v === GRID_OCCUPIED ? obstacle : unknown;
        d[i] = r;
        d[i + 1] = g;
        d[i + 2] = b;
        d[i + 3] = 255;
      }
      ctx.putImageData(cells, 0, 0);
      setFailed(false);
    };
    image.onerror = () => {
      if (!cancelled) setFailed(true);
    };
    image.src = url;
    return () => {
      cancelled = true;
    };
  }, [url, theme]);

  return failed ? (
    <p role="status" className="text-body text-hf-secondary">
      The grid image could not be loaded. Reload the page to try again.
    </p>
  ) : (
    <canvas
      ref={canvas}
      role="img"
      aria-label={label}
      className="max-h-160 w-auto max-w-full self-start rounded-md border border-hf-subtle"
    />
  );
}
