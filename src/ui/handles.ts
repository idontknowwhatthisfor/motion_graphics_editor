/**
 * Math behind the viewer's scale / rotate / anchor handles and its snapping.
 * Pure functions (no DOM), tested in tests/handles.test.ts. Points are in
 * composition pixels unless a name says "local" (the layer's own space).
 */
import { apply, invert, type Mat } from "../core/geometry";
import type { Composition, Vec2 } from "../core/types";

/** Handle positions as fractions of the layer's box; 0.5 = that axis is not scaled. */
export const SCALE_HANDLES: { id: string; f: Vec2 }[] = [
  { id: "nw", f: [0, 0] },
  { id: "n", f: [0.5, 0] },
  { id: "ne", f: [1, 0] },
  { id: "e", f: [1, 0.5] },
  { id: "se", f: [1, 1] },
  { id: "s", f: [0.5, 1] },
  { id: "sw", f: [0, 1] },
  { id: "w", f: [0, 0.5] },
];

const round = (n: number, step: number) => Math.round(n / step) * step;
const clean = (n: number) => Math.round(n * 1000) / 1000 + 0;

/** True when the layer is not squashed flat, so dragging can be mapped back into it. */
export const isUsable = (m: Mat) => Math.abs(m[0] * m[3] - m[1] * m[2]) > 1e-6;
/** True when the layer's sides are horizontal and vertical on screen. */
export const isUpright = (m: Mat) => Math.abs(m[1]) < 1e-6 && Math.abs(m[2]) < 1e-6;

/**
 * New scale (percent) that puts the dragged handle at `target`. The anchor
 * point stays where it is. `matrix` and `scale` are from the drag's start.
 */
export function scaleTo(o: { matrix: Mat; anchor: Vec2; scale: Vec2; handle: Vec2; f: Vec2; target: Vec2; proportional: boolean }): Vec2 {
  const q = apply(invert(o.matrix), o.target);
  const from: Vec2 = [o.handle[0] - o.anchor[0], o.handle[1] - o.anchor[1]];
  const to: Vec2 = [q[0] - o.anchor[0], q[1] - o.anchor[1]];
  const on = [0, 1].map((i) => o.f[i] !== 0.5 && Math.abs(from[i]) > 1e-6);
  let k: Vec2 = [on[0] ? to[0] / from[0] : 1, on[1] ? to[1] / from[1] : 1];
  if (o.proportional && (on[0] || on[1])) {
    // Project the pointer onto the line anchor -> handle, measured in scaled units.
    const a = [0, 1].map((i) => (on[i] ? from[i] * o.scale[i] : 0));
    const b = [0, 1].map((i) => (on[i] ? to[i] * o.scale[i] : 0));
    const f = (a[0] * b[0] + a[1] * b[1]) / (a[0] * a[0] + a[1] * a[1]);
    k = [f, f];
  }
  return [0, 1].map((i) => {
    if (k[i] === 1) return o.scale[i];
    const v = clean(round(o.scale[i] * k[i], 0.1));
    // Never exactly flat: a layer at 0% has no box left to grab.
    return Math.abs(v) < 1 ? (v < 0 ? -1 : 1) : v;
  }) as Vec2;
}

/** Signed turn in degrees (-180..180) from `a` to `b` around `pivot`. */
export function turn(pivot: Vec2, a: Vec2, b: Vec2): number {
  const d = ((Math.atan2(b[1] - pivot[1], b[0] - pivot[0]) - Math.atan2(a[1] - pivot[1], a[0] - pivot[0])) * 180) / Math.PI;
  return d > 180 ? d - 360 : d < -180 ? d + 360 : d;
}
export const roundAngle = (deg: number, step15: boolean) => clean(round(deg, step15 ? 15 : 0.1));

/** How far position must move so the layer stays put when its anchor moves by `d` (local). */
export function anchorShift(d: Vec2, scalePct: Vec2, rotationDeg: number): Vec2 {
  const r = (rotationDeg * Math.PI) / 180;
  const x = (d[0] * scalePct[0]) / 100;
  const y = (d[1] * scalePct[1]) / 100;
  return [x * Math.cos(r) - y * Math.sin(r), x * Math.sin(r) + y * Math.cos(r)];
}

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}
export const boxPoint = (b: Box, f: Vec2): Vec2 => [b.x + b.width * f[0], b.y + b.height * f[1]];
export const CORNERS: Vec2[] = [[0, 0], [1, 0], [1, 1], [0, 1]];

/** Upright box around points. */
export function bounds(pts: Vec2[]): Box {
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

/** Start, centre and end of a box along x (0) or y (1). */
export const stops = (b: Box, axis: 0 | 1): number[] => {
  const s = axis ? b.y : b.x;
  const n = axis ? b.height : b.width;
  return [s, s + n / 2, s + n];
};

/** Smallest move that puts one of `values` on one of `targets`, if within `reach`. */
export function snapAxis(values: number[], targets: number[], reach: number): { delta: number; at: number } | null {
  let best: { delta: number; at: number } | null = null;
  for (const v of values)
    for (const at of targets) {
      const delta = at - v;
      if (Math.abs(delta) <= reach && (!best || Math.abs(delta) < Math.abs(best.delta) - 1e-9)) best = { delta, at };
    }
  return best;
}

/** True when any of the layer's parents is in `ids` (so it already moves with them). */
export function hasAncestorIn(comp: Composition, layerId: string, ids: string[]): boolean {
  const seen = new Set<string>([layerId]);
  let l = comp.layers.find((x) => x.id === layerId);
  while (l?.parentId && !seen.has(l.parentId)) {
    if (ids.includes(l.parentId)) return true;
    seen.add(l.parentId);
    l = comp.layers.find((x) => x.id === l!.parentId);
  }
  return false;
}
