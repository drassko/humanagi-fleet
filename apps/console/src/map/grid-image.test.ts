// Synthetic test data: tiny made-up grids, not a real map (CLAUDE.md §5.2).
import type { Rgba } from "@humanagi/design-system";
import { describe, expect, it } from "vitest";
import {
  downsample,
  fetchGrid,
  GRID_FREE,
  GRID_OCCUPIED,
  GRID_UNKNOWN,
  paintGrid,
  type GridColours,
} from "./grid-image";

const F = GRID_FREE;
const O = GRID_OCCUPIED;
const U = GRID_UNKNOWN;
const rgba = (n: number): Rgba => [n, n, n, 255];
const DARK: GridColours = { free: rgba(20), obstacle: rgba(110), unknown: rgba(10) };
const LIGHT: GridColours = { free: rgba(255), obstacle: rgba(60), unknown: rgba(228) };

describe("grid-image (F-14a plan item 40)", () => {
  it("fetches once and paints both themes from the same codes", async () => {
    let fetches = 0;
    const grid = await fetchGrid("/files/grid.png", {
      fetch: () => {
        fetches += 1;
        return Promise.resolve(new Response(new Blob([new Uint8Array([1])])));
      },
      decode: () => Promise.resolve({ width: 3, height: 1, codes: new Uint8Array([F, O, U]) }),
    });
    const dark = paintGrid(grid, DARK);
    const light = paintGrid(grid, LIGHT);
    expect(fetches).toBe(1);
    expect([...dark]).toEqual([20, 20, 20, 255, 110, 110, 110, 255, 10, 10, 10, 255]);
    expect([...light]).toEqual([255, 255, 255, 255, 60, 60, 60, 255, 228, 228, 228, 255]);
  });

  it("refuses a failed fetch", async () => {
    await expect(
      fetchGrid("/files/grid.png", {
        fetch: () => Promise.resolve(new Response("", { status: 403 })),
      }),
    ).rejects.toThrow("HTTP 403");
  });

  it("downsamples to the texture limit by an integer factor, keeping obstacles", () => {
    // 5 × 2 cells into a limit of 2: factor 3 → 2 × 1.
    const grid = {
      width: 5,
      height: 2,
      factor: 1,
      codes: new Uint8Array([U, F, U, U, U, U, U, O, O, U]),
    };
    const small = downsample(grid, 2);
    expect(small).toMatchObject({ width: 2, height: 1, factor: 3 });
    expect([...small.codes]).toEqual([O, O]);
    // A block with a free cell and no obstacle is free.
    expect([
      ...downsample({ ...grid, codes: new Uint8Array([U, F, U, U, U, U, U, U, O, U]) }, 2).codes,
    ]).toEqual([F, O]);
    expect(downsample(grid, 8)).toBe(grid);
  });
});
