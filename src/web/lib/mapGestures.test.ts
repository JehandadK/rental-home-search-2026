import { describe, expect, it } from "vitest";
import { pinchView, startPinch } from "./mapGestures";

const IDENTITY = { scale: 1, tx: 0, ty: 0 };
/** Where a base-map point lands on screen under a view. */
const onScreen = (view: { scale: number; tx: number; ty: number }, x: number, y: number) =>
  ({ x: x * view.scale + view.tx, y: y * view.scale + view.ty });

describe("pinchView", () => {
  it("zooms by how far the fingers spread, about the point between them", () => {
    const start = startPinch(IDENTITY, { x: 400, y: 300 }, { x: 600, y: 300 });
    const view = pinchView(start, { x: 300, y: 300 }, { x: 700, y: 300 }, 1, 20);
    expect(view.scale).toBe(2);
    // The map point that was between the fingers (500, 300) is still there.
    expect(onScreen(view, 500, 300)).toEqual({ x: 500, y: 300 });
  });

  it("pans when both fingers move together", () => {
    const start = startPinch({ scale: 3, tx: -100, ty: -50 }, { x: 200, y: 200 }, { x: 300, y: 200 });
    const view = pinchView(start, { x: 240, y: 230 }, { x: 340, y: 230 }, 1, 20);
    expect(view).toEqual({ scale: 3, tx: -60, ty: -20 });
  });

  it("keeps the scale within its limits and the centre fixed", () => {
    const start = startPinch({ scale: 2, tx: 0, ty: 0 }, { x: 100, y: 100 }, { x: 300, y: 100 });
    const out = pinchView(start, { x: 190, y: 100 }, { x: 210, y: 100 }, 1, 20);
    expect(out.scale).toBe(1);
    expect(onScreen(out, 100, 50)).toEqual({ x: 200, y: 100 });
    const closeUp = pinchView(start, { x: -5000, y: 100 }, { x: 5000, y: 100 }, 1, 20);
    expect(closeUp.scale).toBe(20);
  });

  it("does not divide by zero when the fingers start on one point", () => {
    const start = startPinch(IDENTITY, { x: 50, y: 50 }, { x: 50, y: 50 });
    expect(pinchView(start, { x: 40, y: 50 }, { x: 60, y: 50 }, 1, 20)).toEqual(IDENTITY);
  });
});
