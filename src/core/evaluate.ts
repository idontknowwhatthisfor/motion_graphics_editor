/**
 * Evaluates a composition at a time into a flat, fully resolved scene: every
 * animated property becomes a plain value and every layer gets a world
 * matrix. The renderer (preview AND export) draws only this, which is what
 * keeps the editor preview and the exported video identical.
 */
import { lerpColor } from "./color";
import { cropMask } from "./crop";
import { ExpressionError, evaluateExpression, seedOf } from "./expressions";
import { ellipseToD, layerMatrix, multiply, offsetPathD, pathToD, rectToD, repeatMatrix, trimDash, type Mat } from "./geometry";
import { rawValueAt, setExpressionHook, valueAt, type ExpressionHook } from "./interpolate";
import { forEachProp, getProp } from "./props";
import { reached, TIME_EPS } from "./time";
import type {
  AnimValue,
  BrandKit,
  Prop,
  Asset,
  BlendMode,
  Color,
  CombineMode,
  Composition,
  Effect,
  Layer,
  MaskMode,
  MatteMode,
  Paint,
  Project,
  SelectorShape,
  TextAnimator,
  Vec2,
} from "./types";

export type ResolvedPaint =
  | { kind: "solid"; color: Color }
  | { kind: "linear" | "radial"; stops: { offset: number; color: Color }[]; start: Vec2; end: Vec2 };

export interface ResolvedMask {
  id: string;
  d: string;
  mode: MaskMode;
  inverted: boolean;
  opacity: number;
  feather: number;
}

export interface CharState {
  opacity: number; // 0–1 multiplier
  dx: number;
  dy: number;
  sx: number; // multiplier
  sy: number;
  rot: number; // degrees
  fill: Color;
  blur: number;
}

export interface ResolvedPerspective {
  tiltX: number;
  tiltY: number;
  distance: number;
  /** The layer's anchor: the point that stays still while the sheet tilts. */
  origin: Vec2;
  dof: { fStop: number; focus: number; sharpZone: number } | null;
}

export type ResolvedContent =
  | { type: "solid"; color: Color; width: number; height: number }
  | {
      type: "shape";
      paths: string[];
      combine: CombineMode;
      fill: { paint: ResolvedPaint; opacity: number } | null;
      stroke: {
        paint: ResolvedPaint;
        width: number;
        opacity: number;
        lineCap: string;
        lineJoin: string;
        trim: { dasharray: string; dashoffset: number } | null;
      } | null;
      /** Repeater copies, bottom first (ED-09); null = draw once. */
      repeats: { matrix: Mat; opacity: number }[] | null;
    }
  | {
      type: "text";
      text: string;
      family: string;
      weight: number;
      italic: boolean;
      size: number;
      tracking: number;
      lineHeight: number;
      align: "left" | "center" | "right";
      fill: Color;
      stroke: { color: Color; width: number } | null;
      /** Present when the layer has text animators: one entry per character. */
      chars: CharState[] | null;
    }
  | { type: "image"; src: string; width: number; height: number }
  | { type: "null" }
  | { type: "reference"; src: string; width: number; height: number; mediaTime: number }
  /** Exported video; frameSrc is set when the exporter extracted stills. */
  | { type: "video"; src: string; width: number; height: number; mediaTime: number; frameSrc: string | null }
  | { type: "audio" }
  | { type: "precomp"; width: number; height: number; scene: ResolvedScene | null; perspective: ResolvedPerspective | null };

export type ResolvedEffect =
  | { kind: "blur"; amount: number }
  | { kind: "glow"; radius: number; intensity: number; color: Color }
  | { kind: "dropShadow"; color: Color; opacity: number; dx: number; dy: number; softness: number }
  | { kind: "colorCorrect"; brightness: number; contrast: number; saturation: number; hue: number }
  | { kind: "gradientOverlay"; gradient: "linear" | "radial"; stops: { offset: number; color: Color }[]; start: Vec2; end: Vec2; opacity: number };

export interface ResolvedLayer {
  id: string;
  name: string;
  matrix: Mat;
  opacity: number; // 0–1
  blendMode: BlendMode;
  masks: ResolvedMask[];
  matte: { layerId: string; mode: MatteMode } | null;
  /** True when another layer uses this one as its track matte. */
  isMatteSource: boolean;
  /** Inside its in/out range and switched on. */
  active: boolean;
  content: ResolvedContent;
  effects: ResolvedEffect[];
}

export interface ResolvedScene {
  width: number;
  height: number;
  background: Color | null;
  time: number;
  /** Bottom-first draw order (reverse of the layer stack). */
  layers: ResolvedLayer[];
}

export interface EvaluateOptions {
  /** Include reference-video layers (true in the editor, false for export). */
  includeReference?: boolean;
  /** Resolve an asset to a URL the renderer can load. */
  assetUrl?: (a: Asset) => string;
  /** Internal: nesting depth for precomps. */
  depth?: number;
}

const MAX_NEST = 8;

export function resolveEffects(effects: Effect[] | undefined, t: number): ResolvedEffect[] {
  const out: ResolvedEffect[] = [];
  for (const e of effects ?? []) {
    if (!e.enabled) continue;
    switch (e.kind) {
      case "blur":
        out.push({ kind: "blur", amount: Math.max(0, valueAt(e.amount, t)) });
        break;
      case "glow":
        out.push({ kind: "glow", radius: Math.max(0, valueAt(e.radius, t)), intensity: Math.max(0, valueAt(e.intensity, t)) / 100, color: valueAt(e.color, t) });
        break;
      case "dropShadow": {
        const a = (valueAt(e.angle, t) * Math.PI) / 180;
        const d = valueAt(e.distance, t);
        out.push({ kind: "dropShadow", color: valueAt(e.color, t), opacity: valueAt(e.opacity, t) / 100, dx: Math.cos(a) * d, dy: Math.sin(a) * d, softness: Math.max(0, valueAt(e.softness, t)) });
        break;
      }
      case "colorCorrect":
        out.push({ kind: "colorCorrect", brightness: valueAt(e.brightness, t), contrast: valueAt(e.contrast, t), saturation: valueAt(e.saturation, t), hue: valueAt(e.hue, t) });
        break;
      case "gradientOverlay":
        out.push({
          kind: "gradientOverlay",
          gradient: e.gradient,
          stops: e.stops.map((st) => ({ offset: st.offset, color: valueAt(st.color, t) })),
          start: valueAt(e.start, t),
          end: valueAt(e.end, t),
          opacity: valueAt(e.opacity, t) / 100,
        });
        break;
    }
  }
  return out;
}

function resolvePaint(p: Paint, t: number): ResolvedPaint {
  if (p.kind === "solid") return { kind: "solid", color: valueAt(p.color, t) };
  return {
    kind: p.kind,
    stops: p.stops.map((s) => ({ offset: s.offset, color: valueAt(s.color, t) })),
    start: valueAt(p.start, t),
    end: valueAt(p.end, t),
  };
}

/** Selection amount 0–1 for unit i of n under a range selector. */
export function selectorAmount(
  shape: SelectorShape,
  startPct: number,
  endPct: number,
  offsetPct: number,
  i: number,
  n: number,
): number {
  if (n <= 0) return 0;
  const s = Math.min(startPct, endPct) / 100 + offsetPct / 100;
  const e = Math.max(startPct, endPct) / 100 + offsetPct / 100;
  const u0 = i / n;
  const u1 = (i + 1) / n;
  if (shape === "square") {
    const overlap = Math.max(0, Math.min(u1, e) - Math.max(u0, s));
    return Math.min(1, overlap / (u1 - u0));
  }
  const c = (u0 + u1) / 2;
  const span = e - s;
  if (shape === "rampUp") {
    if (c <= s) return 0;
    if (c >= e) return 1;
    return (c - s) / span;
  }
  if (shape === "rampDown") {
    if (c <= s) return 1;
    if (c >= e) return 0;
    return 1 - (c - s) / span;
  }
  if (c < s || c > e || span <= 0) return 0;
  const x = (c - s) / span;
  if (shape === "triangle") return 1 - Math.abs(2 * x - 1);
  return (1 - Math.cos(2 * Math.PI * x)) / 2; // smooth
}

function unitIndices(text: string, basedOn: TextAnimator["selector"]["basedOn"]): { idx: number[]; count: number } {
  const chars = Array.from(text);
  if (basedOn === "characters") {
    // spaces/newlines are not counted as units (AE "characters excluding spaces")
    let k = 0;
    const idx = chars.map((ch) => (/\s/.test(ch) ? -1 : k++));
    return { idx, count: k };
  }
  let w = -1;
  let inWord = false;
  const idx = chars.map((ch) => {
    if (/\s/.test(ch)) {
      inWord = false;
      return -1;
    }
    if (!inWord) {
      w++;
      inWord = true;
    }
    return w;
  });
  return { idx, count: w + 1 };
}

export function resolveChars(text: string, base: Color, animators: TextAnimator[], t: number): CharState[] {
  const chars = Array.from(text);
  const out: CharState[] = chars.map(() => ({ opacity: 1, dx: 0, dy: 0, sx: 1, sy: 1, rot: 0, fill: base, blur: 0 }));
  for (const an of animators) {
    const { idx, count } = unitIndices(text, an.selector.basedOn);
    const s = valueAt(an.selector.start, t);
    const e = valueAt(an.selector.end, t);
    const o = valueAt(an.selector.offset, t);
    const P = an.props;
    const op = P.opacity ? valueAt(P.opacity, t) / 100 : null;
    const pos = P.position ? valueAt(P.position, t) : null;
    const sc = P.scale ? valueAt(P.scale, t) : null;
    const rot = P.rotation ? valueAt(P.rotation, t) : null;
    const fc = P.fillColor ? valueAt(P.fillColor, t) : null;
    const bl = P.blur ? valueAt(P.blur, t) : null;
    chars.forEach((_, ci) => {
      const u = idx[ci];
      if (u < 0) return;
      const amt = selectorAmount(an.selector.shape, s, e, o, u, count);
      if (amt <= 0) return;
      const c = out[ci];
      if (op !== null) c.opacity *= 1 + (op - 1) * amt;
      if (pos) {
        c.dx += pos[0] * amt;
        c.dy += pos[1] * amt;
      }
      if (sc) {
        c.sx *= 1 + (sc[0] / 100 - 1) * amt;
        c.sy *= 1 + (sc[1] / 100 - 1) * amt;
      }
      if (rot !== null) c.rot += rot * amt;
      if (fc) c.fill = lerpColor(c.fill, fc, amt);
      if (bl !== null) c.blur += bl * amt;
    });
  }
  return out;
}

type EvalProject = Pick<Project, "assets"> & Partial<Pick<Project, "compositions" | "brand">>;

/** Prefix nested layer ids so SVG ids stay unique when a comp is reused. */
function prefixScene(scene: ResolvedScene, prefix: string): ResolvedScene {
  return {
    ...scene,
    layers: scene.layers.map((l) => ({ ...l, id: `${prefix}__${l.id}`, matte: l.matte ? { ...l.matte, layerId: `${prefix}__${l.matte.layerId}` } : null })),
  };
}

function resolveContent(layer: Layer, t: number, assets: Map<string, Asset>, assetUrl: (a: Asset) => string, project: EvalProject, opts: EvaluateOptions): ResolvedContent {
  switch (layer.type) {
    case "precomp": {
      const child = project.compositions?.find((c) => c.id === layer.compId);
      if (!child) return { type: "precomp", width: 100, height: 100, scene: null, perspective: null };
      const depth = (opts.depth ?? 0) + 1;
      const ct = t - layer.inPoint + layer.timeOffset;
      const scene =
        depth > MAX_NEST || !reached(ct, 0) || reached(ct, child.duration)
          ? null
          : prefixScene(evaluateComposition(project, child, ct, { ...opts, depth }), layer.id);
      const pv = layer.perspective;
      const perspective = pv
        ? { tiltX: valueAt(pv.tiltX, t), tiltY: valueAt(pv.tiltY, t), distance: Math.max(100, valueAt(pv.distance, t)), origin: valueAt(layer.transform.anchor, t),
            dof: pv.dof ? { fStop: Math.max(0.5, valueAt(pv.dof.fStop, t)), focus: valueAt(pv.dof.focus, t), sharpZone: Math.max(0, valueAt(pv.dof.sharpZone, t)) } : null }
        : null;
      return { type: "precomp", width: child.width, height: child.height, scene, perspective };
    }
    case "solid":
      return { type: "solid", color: valueAt(layer.color, t), width: layer.width, height: layer.height };
    case "null":
      return { type: "null" };
    case "image": {
      const a = assets.get(layer.assetId);
      return { type: "image", src: a ? assetUrl(a) : "", width: a?.width ?? 100, height: a?.height ?? 100 };
    }
    case "audio":
      return { type: "audio" };
    case "video": {
      const a = assets.get(layer.assetId);
      const mediaTime = Math.max(0, t - layer.inPoint + layer.mediaOffset);
      let frameSrc: string | null = null;
      if (a?.frames && a.frames.count > 0) {
        const i = Math.max(0, Math.min(a.frames.count - 1, Math.floor(mediaTime * a.frames.fps + 1e-6)));
        frameSrc = a.frames.pattern.replace("%05d", String(i + 1).padStart(5, "0"));
      }
      return { type: "video", src: a ? assetUrl(a) : "", width: a?.width ?? 1920, height: a?.height ?? 1080, mediaTime, frameSrc };
    }
    case "reference": {
      const a = assets.get(layer.assetId);
      return {
        type: "reference",
        src: a ? assetUrl(a) : "",
        width: a?.width ?? 1920,
        height: a?.height ?? 1080,
        mediaTime: Math.max(0, t - layer.inPoint + layer.mediaOffset),
      };
    }
    case "shape": {
      const off = layer.offsetPath?.enabled ? valueAt(layer.offsetPath.amount, t) : 0;
      const join = layer.offsetPath?.join ?? "miter";
      const grow = (v: Vec2): Vec2 => [Math.max(0, v[0] + 2 * off), Math.max(0, v[1] + 2 * off)];
      const paths = layer.geometry.map((g) => {
        if (g.kind === "rect") {
          const r = valueAt(g.roundness, t);
          return rectToD(valueAt(g.position, t), grow(valueAt(g.size, t)), off && (join === "round" || r > 0) ? Math.max(0, r + off) : r);
        }
        if (g.kind === "ellipse") return ellipseToD(valueAt(g.position, t), grow(valueAt(g.size, t)), g.legacyPath);
        return off ? offsetPathD(valueAt(g.path, t), off, join) : pathToD(valueAt(g.path, t));
      });
      let repeats: { matrix: Mat; opacity: number }[] | null = null;
      const rp = layer.repeater;
      if (rp?.enabled) {
        const n = Math.max(0, Math.min(200, Math.round(valueAt(rp.copies, t))));
        const o = valueAt(rp.offset, t);
        const a = valueAt(rp.anchor, t);
        const p = valueAt(rp.position, t);
        const sc = valueAt(rp.scale, t);
        const rot = valueAt(rp.rotation, t);
        const o0 = valueAt(rp.startOpacity, t);
        const o1 = valueAt(rp.endOpacity, t);
        repeats = Array.from({ length: n }, (_, i) => ({
          matrix: repeatMatrix(a, p, sc, rot, i + o),
          opacity: Math.max(0, Math.min(1, (o0 + (o1 - o0) * (n > 1 ? i / (n - 1) : 0)) / 100)),
        }));
      }
      const trim = layer.trim.enabled
        ? trimDash(valueAt(layer.trim.start, t), valueAt(layer.trim.end, t), valueAt(layer.trim.offset, t))
        : null;
      return {
        type: "shape",
        paths,
        combine: layer.combine,
        fill: layer.fill.enabled
          ? { paint: resolvePaint(layer.fill.paint, t), opacity: valueAt(layer.fill.opacity, t) / 100 }
          : null,
        stroke: layer.stroke.enabled
          ? {
              paint: resolvePaint(layer.stroke.paint, t),
              width: valueAt(layer.stroke.width, t),
              opacity: valueAt(layer.stroke.opacity, t) / 100,
              lineCap: layer.stroke.lineCap,
              lineJoin: layer.stroke.lineJoin,
              trim,
            }
          : null,
        repeats,
      };
    }
    case "text": {
      const st = layer.style;
      const fill = valueAt(st.fill, t);
      return {
        type: "text",
        text: layer.text,
        family: st.family,
        weight: st.weight,
        italic: st.italic,
        size: valueAt(st.size, t),
        tracking: valueAt(st.tracking, t),
        lineHeight: st.lineHeight,
        align: st.align,
        fill,
        stroke: st.stroke ? { color: valueAt(st.stroke.color, t), width: valueAt(st.stroke.width, t) } : null,
        chars: layer.animators.length ? resolveChars(layer.text, fill, layer.animators, t) : null,
      };
    }
  }
}

/** World matrix of a layer, following its parent chain (ED-04 parenting). */
export function worldMatrix(comp: Composition, layer: Layer, t: number, seen = new Set<string>()): Mat {
  const tr = layer.transform;
  const local = layerMatrix(valueAt(tr.anchor, t), valueAt(tr.position, t), valueAt(tr.scale, t), valueAt(tr.rotation, t));
  if (!layer.parentId || seen.has(layer.id)) return local;
  const parent = comp.layers.find((l) => l.id === layer.parentId);
  if (!parent) return local;
  seen.add(layer.id);
  return multiply(worldMatrix(comp, parent, t, seen), local);
}

// ---------- expressions (ED-12) ----------
type Owner = { layer: Layer; index: number; path: string };
const ownerCache = new WeakMap<Composition, Map<Prop, Owner>>();
/** Which layer and path each expression-bearing property belongs to (cached per immutable comp). */
function owners(comp: Composition): Map<Prop, Owner> {
  let m = ownerCache.get(comp);
  if (!m) {
    m = new Map();
    comp.layers.forEach((layer, index) =>
      forEachProp(layer, (p, path) => {
        if (p.expression) m!.set(p, { layer, index, path });
      }),
    );
    ownerCache.set(comp, m);
  }
  return m;
}

function exprContext(comp: Composition, o: Owner, p: Prop, t: number, base: AnimValue, brand?: BrandKit) {
  return {
    brand: brand ? Object.fromEntries(brand.colors.map((c) => [c.name, c.color])) : undefined,
    value: base,
    time: t,
    prop: p,
    seed: seedOf(`${o.layer.id}|${o.path}`),
    vars: {
      frame: Math.round(t * comp.fps),
      fps: comp.fps,
      inPoint: o.layer.inPoint,
      outPoint: o.layer.outPoint,
      index: o.index + 1,
      width: comp.width,
      height: comp.height,
      duration: comp.duration,
    },
    rawAt: (x: number) => rawValueAt(p, x),
    link: (name: string, path: string, x: number) => {
      const L = comp.layers.find((l) => l.id === name) ?? comp.layers.find((l) => l.name === name);
      if (!L) throw new ExpressionError(`No layer named "${name}" in this composition`);
      const q = getProp(L, path);
      if (!q) throw new ExpressionError(`Layer "${L.name}" has no property ${path}`);
      return valueAt(q, x);
    },
  };
}

export function expressionHook(comp: Composition, brand?: BrandKit): ExpressionHook {
  const map = owners(comp);
  const active = new Set<Prop>();
  return (p, t, base) => {
    const o = map.get(p);
    if (!o || active.has(p)) return base; // unknown, or a link loop: use the plain value
    active.add(p);
    try {
      return evaluateExpression(p.expression!, exprContext(comp, o, p, t, base, brand));
    } catch {
      return base; // a broken expression never breaks a render; the Inspector shows the error
    } finally {
      active.delete(p);
    }
  };
}

/** Run `fn` with this comp's expressions applied, so valueAt and worldMatrix give what is drawn. */
export function withExpressions<T>(comp: Composition, brand: BrandKit | undefined, fn: () => T): T {
  const prev = setExpressionHook(expressionHook(comp, brand));
  try {
    return fn();
  } finally {
    setExpressionHook(prev);
  }
}

/** Evaluate one property's expression and report its result or error (for the Inspector and MCP). */
export function checkExpression(comp: Composition, layerId: string, path: string, t: number, brand?: BrandKit): { value?: AnimValue; error?: string } {
  const layer = comp.layers.find((l) => l.id === layerId);
  const p = layer && getProp(layer, path);
  if (!layer || !p?.expression) return {};
  const prev = setExpressionHook(expressionHook(comp, brand));
  try {
    const o = owners(comp).get(p) ?? { layer, index: comp.layers.indexOf(layer), path };
    return { value: evaluateExpression(p.expression, exprContext(comp, o, p, t, rawValueAt(p, t), brand)) };
  } catch (e) {
    return { error: (e as Error).message };
  } finally {
    setExpressionHook(prev);
  }
}

export function evaluateComposition(
  project: EvalProject,
  comp: Composition,
  t: number,
  opts: EvaluateOptions = {},
): ResolvedScene {
  // A nested comp's time is a sum and carries float noise. Put a time that is meant to be on a
  // frame back on it, so formulas also see what they see when the comp is opened on its own.
  const frame = snapToFrame(t, comp.fps);
  if (Math.abs(t - frame) < TIME_EPS) t = frame;
  const prevHook = setExpressionHook(expressionHook(comp, project.brand));
  try {
    return evaluateCompositionInner(project, comp, t, opts);
  } finally {
    setExpressionHook(prevHook);
  }
}

function evaluateCompositionInner(project: EvalProject, comp: Composition, t: number, opts: EvaluateOptions): ResolvedScene {
  const assets = new Map(project.assets.map((a) => [a.id, a]));
  const assetUrl = opts.assetUrl ?? ((a: Asset) => a.src);
  const matteSources = new Set(comp.layers.filter((l) => l.matte).map((l) => l.matte!.layerId));
  const layers: ResolvedLayer[] = [];
  for (let i = comp.layers.length - 1; i >= 0; i--) {
    const l = comp.layers[i];
    if (l.type === "reference" && !opts.includeReference) continue;
    const crop = cropMask(l, t, assets, project.compositions);
    layers.push({
      id: l.id,
      name: l.name,
      matrix: worldMatrix(comp, l, t),
      opacity: Math.max(0, Math.min(1, valueAt(l.transform.opacity, t) / 100)),
      blendMode: l.blendMode,
      masks: [...l.masks.map((m) => ({
        id: m.id,
        d: pathToD(valueAt(m.path, t)),
        mode: m.mode,
        inverted: m.inverted,
        opacity: valueAt(m.opacity, t) / 100,
        feather: valueAt(m.feather, t),
      })), ...(crop ? [{ id: "crop", mode: "intersect" as const, inverted: false, opacity: 1, ...crop }] : [])],
      matte: l.matte,
      isMatteSource: matteSources.has(l.id),
      active: l.visible && reached(t, l.inPoint) && !reached(t, l.outPoint),
      content: resolveContent(l, t, assets, assetUrl, project, opts),
      effects: resolveEffects(l.effects, t),
    });
  }
  return { width: comp.width, height: comp.height, background: comp.background, time: t, layers };
}

/** Snap a time to the nearest frame boundary of the composition. */
export function snapToFrame(t: number, fps: number): number {
  return Math.round(t * fps) / fps;
}
export function frameCount(comp: Pick<Composition, "duration" | "fps">): number {
  return Math.round(comp.duration * comp.fps);
}
