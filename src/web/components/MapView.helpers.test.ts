// @vitest-environment jsdom
// The pure helpers of the canvas map. The canvas itself is not rendered here;
// pinch maths lives in lib/mapGestures and has its own tests.
import { describe, expect, it } from "vitest";
import type { ScoredRow } from "../../domain/scoring";
import { canvasCoords, fitView, ringsDrawable, travelMinutes } from "./MapView";

const row = (lat: number | null | undefined, lon: number | null | undefined) =>
  ({ listing: { lat, lon } }) as unknown as ScoredRow;

/** A projection where the point's own lon/lat are canvas units, so cases read plainly. */
const identityProject = (lat: number, lon: number) => ({ x: lon, y: lat });

describe("travelMinutes", () => {
  it("words a walk in English and Japanese", () => {
    expect(travelMinutes(8, "walk", "en")).toBe("8 min walk");
    expect(travelMinutes(8, "walk", "ja")).toBe("徒歩8分");
  });

  it("words a ride in English and Japanese", () => {
    expect(travelMinutes(3, "bicycle", "en")).toBe("3 min ride");
    expect(travelMinutes(3, "bicycle", "ja")).toBe("自転車3分");
  });

  it("rounds to whole minutes", () => {
    expect(travelMinutes(7.4, "walk", "en")).toBe("7 min walk");
    expect(travelMinutes(7.6, "walk", "en")).toBe("8 min walk");
  });
});

describe("ringsDrawable", () => {
  it("accepts a positive finite speed", () => {
    expect(ringsDrawable(80)).toBe(true);
    expect(ringsDrawable(0.5)).toBe(true);
  });

  it("refuses a missing, zero, negative or infinite speed", () => {
    // A zero detour factor makes the speed Infinity, which would draw a ring across the whole map.
    for (const value of [undefined, 0, -80, Infinity, NaN]) expect(ringsDrawable(value)).toBe(false);
  });
});

describe("canvasCoords", () => {
  const canvasAt = (rect: { left: number; top: number; height: number }) =>
    ({ getBoundingClientRect: () => rect }) as unknown as HTMLCanvasElement;

  it("scales client pixels to canvas units from the canvas's own top-left", () => {
    // The canvas is drawn 680 units tall; at 340 px tall, one pixel is two units.
    const canvas = canvasAt({ left: 10, top: 20, height: 340 });
    expect(canvasCoords(canvas, 10, 20)).toEqual({ mx: 0, my: 0 });
    expect(canvasCoords(canvas, 60, 120)).toEqual({ mx: 100, my: 200 });
  });

  it("is the identity at full height", () => {
    expect(canvasCoords(canvasAt({ left: 0, top: 0, height: 680 }), 123, 45)).toEqual({ mx: 123, my: 45 });
  });

  it("goes negative outside the canvas", () => {
    const { mx, my } = canvasCoords(canvasAt({ left: 100, top: 100, height: 680 }), 90, 80);
    expect(mx).toBe(-10);
    expect(my).toBe(-20);
  });
});

describe("fitView", () => {
  const IDENTITY = { scale: 1, tx: 0, ty: 0 };

  it("shows the whole map when there are no listings", () => {
    expect(fitView([], identityProject, 10)).toEqual(IDENTITY);
  });

  it("shows the whole map when no listing has coordinates", () => {
    expect(fitView([row(null, null), row(undefined, 139.8), row(35.8, undefined)], identityProject, 10)).toEqual(IDENTITY);
  });

  it("zooms to a single listing, up to the largest fitting zoom, and centres it", () => {
    const view = fitView([row(300, 400)], identityProject, 6);
    expect(view.scale).toBe(6);
    // The listing lands in the middle of the 1100 x 680 canvas.
    expect(400 * view.scale + view.tx).toBeCloseTo(550);
    expect(300 * view.scale + view.ty).toBeCloseTo(340);
  });

  it("zooms to fit a group of listings with a margin", () => {
    const view = fitView([row(100, 100), row(200, 300)], identityProject, 50);
    // 200 wide x 100 tall: limited by width, (1100 - 80) / 200.
    expect(view.scale).toBeCloseTo(5.1);
    expect(200 * view.scale + view.tx).toBeCloseTo(550);
    expect(150 * view.scale + view.ty).toBeCloseTo(340);
    // Every listing is inside the canvas.
    for (const [x, y] of [[100, 100], [300, 200]]) {
      expect(x * view.scale + view.tx).toBeGreaterThan(0);
      expect(x * view.scale + view.tx).toBeLessThan(1100);
      expect(y * view.scale + view.ty).toBeGreaterThan(0);
      expect(y * view.scale + view.ty).toBeLessThan(680);
    }
  });

  it("keeps the whole map when the listings already fill it", () => {
    expect(fitView([row(0, 0), row(680, 1100)], identityProject, 10)).toEqual(IDENTITY);
  });

  it("ignores listings without coordinates among those that have them", () => {
    const withGaps = fitView([row(100, 100), row(null, null), row(200, 300)], identityProject, 50);
    expect(withGaps).toEqual(fitView([row(100, 100), row(200, 300)], identityProject, 50));
  });

  it("never zooms past the largest zoom it is allowed", () => {
    expect(fitView([row(100, 100), row(100.5, 100.5)], identityProject, 3).scale).toBe(3);
  });

  it("does not zoom out below the whole map even if the allowed zoom is under 1", () => {
    expect(fitView([row(100, 100), row(110, 110)], identityProject, 0.2)).toEqual(IDENTITY);
  });
});
