/**
 * How far layers and scenes reach. Only generous boxes: they decide how much of
 * a tilted sheet an export draws and how large an area effects work on
 * (renderer.ts, sheetPart and effectArea), so too large costs a little time,
 * and too small would cut something off.
 */
import type { ResolvedContent, ResolvedLayer, ResolvedPerspective, ResolvedScene } from "../core/evaluate";
import { apply, type Mat } from "../core/geometry";
import { fontString, type MeasureText } from "./font";

/** Left, top, right, bottom. */
export type Box = [number, number, number, number];
/** For what could be anywhere, such as a sheet that runs to the horizon. */
export const EVERYWHERE: Box = [-1e6, -1e6, 1e6, 1e6];

const union = (boxes: (Box | null)[]): Box | null =>
  boxes.reduce((a, b) => (a && b ? [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])] : (a ?? b)), null);
const grow = (b: Box | null, by: number): Box | null => b && [b[0] - by, b[1] - by, b[2] + by, b[3] + by];
export const cornersOf = (b: Box): [number, number][] => [[b[0], b[1]], [b[2], b[1]], [b[0], b[3]], [b[2], b[3]]];
export const around = (points: number[][]): Box => {
  const [xs, ys] = [0, 1].map((i) => points.map((p) => p[i]));
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
};
const placed = (b: Box | null, m: Mat): Box | null => b && (b[0] <= EVERYWHERE[0] ? b : around(cornersOf(b).map((p) => apply(m, p))));

/** How far a layer's effects spread it out (px). */
export function spreadOf(effects: ResolvedLayer["effects"]): number {
  let n = 0;
  for (const e of effects) {
    if (e.kind === "blur") n += 2 * e.amount;
    else if (e.kind === "glow") n += 2 * e.radius;
    else if (e.kind === "dropShadow") n += 2 * e.softness + Math.hypot(e.dx, e.dy);
  }
  return n;
}

/** Around the points a path mentions; curves stay inside their handles. */
function pathBox(d: string): Box | null {
  const points: number[][] = [];
  let [x, y] = [0, 0];
  for (const [, cmd, rest] of d.matchAll(/([MLHVCAZ])([^MLHVCAZ]*)/g)) {
    const n = (rest.match(/-?[\d.]+(?:e-?\d+)?/g) ?? []).map(Number);
    if (cmd === "H") x = n[0];
    else if (cmd === "V") y = n[0];
    else if (cmd === "A") {
      // Half an ellipse at most, so it reaches one radius past its ends.
      for (const [px, py] of [[x, y], [n[5], n[6]]]) points.push([px - n[0], py - n[1]], [px + n[0], py + n[1]]);
      [x, y] = [n[5], n[6]];
    } else for (let i = 0; i + 1 < n.length; i += 2) points.push(([x, y] = [n[i], n[i + 1]]));
    if (cmd !== "Z") points.push([x, y]);
  }
  return points.length ? around(points) : null;
}

/**
 * Where a tilt puts a point of its sheet, before the layer's own transform:
 * CSS perspective(distance) rotateX(tiltX) rotateY(tiltY) around the origin.
 * Null for a point behind the camera, or too close to it to tell.
 */
export function tilted([px, py]: number[], pv: ResolvedPerspective): [number, number] | null {
  const [a, b] = [(pv.tiltX * Math.PI) / 180, (pv.tiltY * Math.PI) / 180];
  const [x, y] = [px - pv.origin[0], py - pv.origin[1]];
  const w = 1 + (Math.sin(b) * Math.cos(a) * x - Math.sin(a) * y) / pv.distance;
  return w > 0.05 ? [(Math.cos(b) * x) / w + pv.origin[0], (Math.sin(a) * Math.sin(b) * x + Math.cos(a) * y) / w + pv.origin[1]] : null;
}

function textBox(c: Extract<ResolvedContent, { type: "text" }>, measure: MeasureText): Box | null {
  const font = fontString(c);
  /** Where a line starts and ends, as its letters are spaced. */
  const run = (text: string, align: string, tracking: number): [number, number] => {
    const [width, spacing] = [measure(text, font), Array.from(text).length * tracking];
    const start = align === "left" ? 0 : (width + spacing) / (align === "right" ? -1 : -2);
    return [start + Math.min(0, spacing), start + width + Math.max(0, spacing)];
  };
  const inkOf = (text: string, align: "left" | "center" | "right", tracking: number): Box => {
    const known = measure.ink?.(text, font, align, tracking);
    if (known) return known;
    const [start, end] = run(text, align, tracking);
    return [start - c.size, -2 * c.size, end + c.size, 1.5 * c.size];
  };
  const stroke = 2 * (c.stroke?.width ?? 0); // a miter reaches four half-widths
  const lines = c.text.split("\n");
  const below = (b: Box, i: number): Box => [b[0], b[1] + i * c.size * c.lineHeight, b[2], b[3] + i * c.size * c.lineHeight];
  if (!c.chars) {
    // The page may set a line up to 1% wider than the canvas measures it, and space its last letter differently.
    const slack = (b: Box) => grow(b, (b[2] - b[0]) / 100)!;
    return grow(union(lines.map((line, i) => below(slack(inkOf(line, c.align, c.tracking)), i))), stroke + Math.abs(c.tracking));
  }
  // Animated characters move, turn and grow around their own middle (renderer.ts, textContent).
  const middle = -0.35 * c.size;
  let far = 0; // from there to the end of the ink, at most
  for (const ch of new Set(c.text)) {
    const [left, top, right, bottom] = inkOf(ch, "center", 0);
    far = Math.max(far, Math.hypot(Math.max(-left, right), Math.max(middle - top, bottom - middle)));
  }
  const reach = c.chars.map((ch) => Math.abs(ch.dx) + Math.abs(ch.dy) + 2 * Math.max(0, ch.blur) + (far + stroke) * Math.max(Math.abs(ch.sx), Math.abs(ch.sy)));
  const middles = lines.map((line, i) => {
    const [start, end] = run(line, c.align, c.tracking);
    return below([start, middle, end, middle], i);
  });
  return grow(union(middles), Math.max(0, ...reach) + Math.abs(c.tracking));
}

function layerBox(L: ResolvedLayer, measure: MeasureText): Box | null {
  const c = L.content;
  switch (c.type) {
    case "solid":
    case "image":
    case "video":
    case "reference":
      return [0, 0, c.width, c.height];
    case "shape": {
      const stroke = c.stroke ? c.stroke.width * (c.stroke.lineJoin === "miter" ? 2 : 0.75) : 0; // a miter reaches four half-widths
      const one = grow(union(c.paths.map(pathBox)), stroke);
      return c.repeats ? union(c.repeats.map((r) => placed(one, r.matrix))) : one;
    }
    case "text":
      return textBox(c, measure);
    case "precomp": {
      if (!c.scene) return null;
      if (!c.perspective) return [0, 0, c.width, c.height]; // cut off at its frame
      const pv = c.perspective;
      const flat = sceneBox(c.scene, measure);
      const corners = flat && cornersOf(flat).map((p) => tilted(p, pv));
      return corners && grow(corners.every((p) => p) ? around(corners as number[][]) : EVERYWHERE, pv.dof ? 160 : 0);
    }
    default:
      return null;
  }
}

/** Around what a layer draws, effects included, in the pixels of the comp around it; null when that is nothing. */
export const drawnBox = (L: ResolvedLayer, measure: MeasureText): Box | null => grow(placed(layerBox(L, measure), L.matrix), spreadOf(L.effects));

/** Around everything a scene draws, in its own pixels; null when that is nothing. */
export function sceneBox(scene: ResolvedScene, measure: MeasureText): Box | null {
  const drawn = scene.layers.filter((L) => L.active && !L.isMatteSource);
  return union([scene.background ? [0, 0, scene.width, scene.height] : null, ...drawn.map((L) => drawnBox(L, measure))]);
}
