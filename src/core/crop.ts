/**
 * Crop (px from each side of a layer's own box). It is drawn as one more
 * layer mask, so the preview, exports and nested comps all get it for free.
 */
import { pathToD } from "./geometry";
import { valueAt } from "./interpolate";
import type { Asset, Composition, Layer, Vec2 } from "./types";

type Box = { x: number; y: number; width: number; height: number };

/** Layer types that have a box to crop. Text has none until it is measured: precompose it. */
export const canCrop = (l: Layer) => ["image", "video", "reference", "solid", "precomp", "shape"].includes(l.type);

/** The box the crop is measured from, in layer space. */
export function cropBox(l: Layer, t: number, assets: Map<string, Asset>, comps: Composition[] = []): Box | null {
  switch (l.type) {
    case "solid":
      return { x: 0, y: 0, width: l.width, height: l.height };
    case "precomp": {
      const c = comps.find((x) => x.id === l.compId);
      return c ? { x: 0, y: 0, width: c.width, height: c.height } : null;
    }
    case "image":
    case "video":
    case "reference": {
      const a = assets.get(l.assetId);
      const [w, h] = l.type === "image" ? [100, 100] : [1920, 1080];
      return { x: 0, y: 0, width: a?.width ?? w, height: a?.height ?? h };
    }
    case "shape": {
      const pts: Vec2[] = [];
      for (const g of l.geometry) {
        if (g.kind === "rect" || g.kind === "ellipse") {
          const p = valueAt(g.position, t);
          const s = valueAt(g.size, t);
          const w = Math.abs(s[0]) / 2;
          const h = Math.abs(s[1]) / 2;
          pts.push([p[0] - w, p[1] - h], [p[0] + w, p[1] + h]);
        } else for (const q of valueAt(g.path, t).points) pts.push(q.p);
      }
      if (!pts.length) return null;
      const xs = pts.map((p) => p[0]);
      const ys = pts.map((p) => p[1]);
      const x = Math.min(...xs);
      const y = Math.min(...ys);
      return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
    }
    default:
      return null;
  }
}

/** The crop as a mask path, or null when nothing is cut. */
export function cropMask(l: Layer, t: number, assets: Map<string, Asset>, comps?: Composition[]): { d: string; feather: number } | null {
  if (!l.crop) return null;
  const box = cropBox(l, t, assets, comps);
  if (!box) return null;
  const c = l.crop;
  const [left, right, top, bottom] = [c.left, c.right, c.top, c.bottom].map((p) => Math.max(0, valueAt(p, t)));
  if (!left && !right && !top && !bottom) return null;
  // A side that is not cropped reaches far out, so strokes there stay and softness leaves it alone.
  const FAR = 50000;
  const x0 = left ? box.x + left : box.x - FAR;
  const y0 = top ? box.y + top : box.y - FAR;
  const x1 = right ? box.x + box.width - right : box.x + box.width + FAR;
  const y1 = bottom ? box.y + box.height - bottom : box.y + box.height + FAR;
  const pt = (x: number, y: number) => ({ p: [x, y] as Vec2, in: [0, 0] as Vec2, out: [0, 0] as Vec2 });
  const gone = x1 <= x0 || y1 <= y0;
  const points = gone ? [] : [pt(x0, y0), pt(x1, y0), pt(x1, y1), pt(x0, y1)];
  return { d: pathToD({ closed: true, points }), feather: gone ? 0 : Math.max(0, valueAt(c.softness, t)) };
}
