/**
 * Two-finger pinch on the map: the arithmetic, apart from the pointer events
 * that feed it. Points are in the map's frame coordinates, the same space the
 * view's translation lives in.
 */
export interface GestureView {
  scale: number;
  tx: number;
  ty: number;
}

export interface GesturePoint {
  x: number;
  y: number;
}

/** The view and the two fingers as the pinch began. */
export interface PinchStart {
  view: GestureView;
  distance: number;
  centre: GesturePoint;
}

const midpoint = (a: GesturePoint, b: GesturePoint): GesturePoint => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const spread = (a: GesturePoint, b: GesturePoint) => Math.hypot(a.x - b.x, a.y - b.y);

export function startPinch(view: GestureView, a: GesturePoint, b: GesturePoint): PinchStart {
  return { view, distance: spread(a, b), centre: midpoint(a, b) };
}

/**
 * The view while the fingers are at `a` and `b`: zoomed by how far they have
 * spread, with the map point that was between them still between them, so
 * moving both fingers together pans. The scale stays within its limits.
 */
export function pinchView(start: PinchStart, a: GesturePoint, b: GesturePoint, minScale: number, maxScale: number): GestureView {
  const ratio = start.distance > 0 ? spread(a, b) / start.distance : 1;
  const scale = Math.min(maxScale, Math.max(minScale, start.view.scale * ratio));
  const k = scale / start.view.scale;
  const centre = midpoint(a, b);
  return {
    scale,
    tx: centre.x - (start.centre.x - start.view.tx) * k,
    ty: centre.y - (start.centre.y - start.view.ty) * k,
  };
}
