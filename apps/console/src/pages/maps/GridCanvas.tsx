import { readMapColours } from "@humanagi/design-system";
import { useEffect, useRef, useState } from "react";
import { fetchGrid, paintGrid, type GridCodes } from "../../map/grid-image";
import { useTheme } from "../../shell/ThemeProvider";

/**
 * The display grid in the theme's map colours. The stored PNG holds codes
 * (0 free, 100 occupied, 255 unknown), not a picture, so it is never shown as
 * it is: each cell is painted with its map token and repainted when the theme
 * changes (rule 23: a screen is entirely one theme). F-14a: the codes are
 * fetched once and kept (grid-image.ts, shared with the live map), and the
 * colours come from the design system's `readMapColours`.
 */
export function GridCanvas({ url, label }: { url: string; label: string }) {
  const { theme } = useTheme();
  const canvas = useRef<HTMLCanvasElement>(null);
  const [grid, setGrid] = useState<GridCodes | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetchGrid(url).then(
      (g) => {
        if (cancelled) return;
        setGrid(g);
        setFailed(false);
      },
      () => {
        if (!cancelled) setFailed(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [url]);

  useEffect(() => {
    const target = canvas.current;
    if (grid === null || target === null) return;
    void theme; // painted again on a theme change
    target.width = grid.width;
    target.height = grid.height;
    target
      .getContext("2d")
      ?.putImageData(
        new ImageData(
          paintGrid(grid, readMapColours(document.documentElement)),
          grid.width,
          grid.height,
        ),
        0,
        0,
      );
  }, [grid, theme]);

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
