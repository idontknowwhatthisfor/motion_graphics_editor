/**
 * Curve panel logic without the DOM (tested in tests/curves.test.ts): which
 * curves a layer has, how a curve reads and writes a property, and the
 * keyframe easing edits behind the panel's buttons.
 */
import { applyEase } from "../core/easing";
import { checkExpression } from "../core/evaluate";
import { isAnimated, rawValueAt } from "../core/interpolate";
import { getProp, listProps } from "../core/props";
import { TIME_EPS } from "../core/time";
import { fitKeyframes, type FitKey } from "./fit";
import type { AnimValue, Composition, Ease, Keyframe, Layer, Project, Prop, Vec2 } from "../core/types";

/** "xy" = both halves of a scale that is the same in x and y; "progress" = colours and paths. */
export type CurveKind = "number" | "x" | "y" | "xy" | "progress";
export interface Curve {
  id: string;
  path: string;
  label: string;
  kind: CurveKind;
  color: string;
}

const COLORS: Record<string, string> = {
  "transform.position|x": "#f87171",
  "transform.position|y": "#4ade80",
  "transform.scale|xy": "#fbbf24",
  "transform.scale|x": "#fbbf24",
  "transform.scale|y": "#fb923c",
  "transform.rotation|number": "#60a5fa",
  "transform.opacity|number": "#e879f9",
  "transform.anchor|x": "#94a3b8",
  "transform.anchor|y": "#cbd5e1",
  "crop.left|number": "#2dd4bf",
  "crop.right|number": "#a3e635",
  "crop.top|number": "#38bdf8",
  "crop.bottom|number": "#c084fc",
  "crop.softness|number": "#f9a8d4",
};
const MORE = ["#f472b6", "#34d399", "#facc15", "#818cf8", "#fb7185", "#22d3ee"];

const isUniform = (p: Prop) => !p.expression && [p.value, ...(p.keyframes ?? []).map((k) => k.v)].every((v) => Array.isArray(v) && v[0] === v[1]);

export function curvesFor(layer: Layer, paths: string[], label: (path: string) => string, splitScale = false): Curve[] {
  const out: Curve[] = [];
  let extra = 0;
  for (const path of paths) {
    const p = getProp(layer, path);
    if (!p) continue;
    const kinds: CurveKind[] =
      typeof p.value === "number" ? ["number"] : !Array.isArray(p.value) ? ["progress"] : path.endsWith("scale") && !splitScale && isUniform(p) ? ["xy"] : ["x", "y"];
    for (const kind of kinds) {
      const id = `${path}|${kind}`;
      out.push({ id, path, kind, label: label(path) + (kind === "x" ? " X" : kind === "y" ? " Y" : ""), color: COLORS[id] ?? MORE[extra++ % MORE.length] });
    }
  }
  return out;
}

const part = (kind: CurveKind, v: AnimValue): number => (typeof v === "number" ? v : Array.isArray(v) ? v[kind === "y" ? 1 : 0] : 0);

/** Where a keyframe sits on its curve. Colours and paths count up one step per keyframe. */
export function keyValue(c: Curve, kfs: Keyframe[], i: number): number {
  return c.kind === "progress" ? i : part(c.kind, kfs[i].v);
}
/** The curve at time t (keyframes only, without an expression). */
export function curveAt(c: Curve, p: Prop, t: number): number {
  if (c.kind !== "progress") return part(c.kind, rawValueAt(p, t));
  const k = p.keyframes ?? [];
  if (!k.length || t <= k[0].t) return 0;
  for (let i = 0; i < k.length - 1; i++)
    if (t < k[i + 1].t) return i + (k[i].ease.kind === "hold" ? 0 : applyEase(k[i].ease, (t - k[i].t) / (k[i + 1].t - k[i].t)));
  return k.length - 1;
}
/** The last moment a held value is still seen before the keyframe at t: anything closer already counts as t. */
export const justBefore = (t: number) => t - 2 * TIME_EPS;
/** `v` with this curve's part replaced by n. */
export function withPart(c: Curve, v: AnimValue, n: number): AnimValue {
  if (c.kind === "number") return n;
  if (!Array.isArray(v)) return v;
  return c.kind === "xy" ? [n, n] : c.kind === "x" ? [n, v[1]] : [v[0], n];
}

/** How far keyframes may move in time: never onto or past one that stays, nor out of the comp. */
export function clampShift(kfs: Keyframe[], moving: Set<string>, dt: number, frame: number, duration: number): number {
  let lo = -Infinity;
  let hi = Infinity;
  kfs.forEach((k, i) => {
    if (!moving.has(k.id)) return;
    lo = Math.max(lo, -k.t);
    hi = Math.min(hi, Math.max(0, duration - k.t));
    const prev = kfs[i - 1];
    const next = kfs[i + 1];
    if (prev && !moving.has(prev.id)) lo = Math.max(lo, prev.t + frame - k.t);
    if (next && !moving.has(next.id)) hi = Math.min(hi, next.t - frame - k.t);
  });
  // Keyframes already closer than a frame: leave them where they are.
  return lo > hi ? 0 : Math.min(hi, Math.max(lo, dt));
}

type Bezier = Extract<Ease, { kind: "bezier" }>;
const THIRD = 1 / 3;
export const asBezier = (e: Ease): Bezier => (e.kind === "bezier" ? e : { kind: "bezier", x1: THIRD, y1: THIRD, x2: 2 * THIRD, y2: 2 * THIRD });
const tidy = (e: Bezier): Ease =>
  Math.abs(e.x1 - e.y1) < 1e-6 && Math.abs(e.x2 - e.y2) < 1e-6 ? { kind: "linear" } : e;

export type KeyEase = "linear" | "in" | "out" | "inOut" | "hold";
/**
 * Easing seen from the keyframe, as in Resolve: "in" slows down into it (the
 * segment before), "out" speeds up out of it (the segment after). Returns the
 * segments that change, named by the keyframe they start at.
 */
export function easeAtKeys(kfs: Keyframe[], ids: Set<string>, mode: KeyEase): { id: string; ease: Ease }[] {
  const changed = new Map<string, Ease>();
  const now = (k: Keyframe) => changed.get(k.id) ?? k.ease;
  kfs.forEach((k, i) => {
    if (!ids.has(k.id)) return;
    const prev = kfs[i - 1];
    const last = i === kfs.length - 1;
    if (mode === "hold") {
      if (!last) changed.set(k.id, { kind: "hold" });
      return;
    }
    if (prev && mode !== "out" && now(prev).kind !== "hold")
      changed.set(prev.id, tidy({ ...asBezier(now(prev)), ...(mode === "linear" ? { x2: 2 * THIRD, y2: 2 * THIRD } : { x2: 0.58, y2: 1 }) }));
    if (!last && mode !== "in") changed.set(k.id, tidy({ ...asBezier(now(k)), ...(mode === "linear" ? { x1: THIRD, y1: THIRD } : { x1: 0.42, y1: 0 }) }));
  });
  return [...changed].map(([id, ease]) => ({ id, ease }));
}

/** Cut an easing at progress u in time, so a keyframe added there leaves the curve as it was. */
export function splitEase(e: Ease, u: number): [Ease, Ease] {
  if (e.kind !== "bezier") return [{ ...e }, { ...e }];
  const mix = (a: Vec2, b: Vec2, s: number): Vec2 => [a[0] + (b[0] - a[0]) * s, a[1] + (b[1] - a[1]) * s];
  const P: Vec2[] = [[0, 0], [e.x1, e.y1], [e.x2, e.y2], [1, 1]];
  const cut = (s: number) => {
    const [a, b, c] = [mix(P[0], P[1], s), mix(P[1], P[2], s), mix(P[2], P[3], s)];
    const [d, f] = [mix(a, b, s), mix(b, c, s)];
    return { a, c, d, f, m: mix(d, f, s) };
  };
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 50; i++) cut((lo + hi) / 2).m[0] < u ? (lo = (lo + hi) / 2) : (hi = (lo + hi) / 2);
  const { a, c, d, f, m } = cut((lo + hi) / 2);
  const part = (o: Vec2, end: Vec2, h1: Vec2, h2: Vec2): Ease => {
    const w = end[0] - o[0];
    const h = end[1] - o[1];
    if (w < 1e-6 || Math.abs(h) < 1e-6) return { kind: "linear" };
    return { kind: "bezier", x1: (h1[0] - o[0]) / w, y1: (h1[1] - o[1]) / h, x2: (h2[0] - o[0]) / w, y2: (h2[1] - o[1]) / h };
  };
  return [part([0, 0], m, a, d), part(m, [1, 1], f, c)];
}

/** Axis lines at round numbers. */
export function gridLines(min: number, max: number, want = 5): number[] {
  const raw = (max - min) / want;
  if (!(raw > 0)) return [];
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((n) => n * mag).find((s) => s >= raw)!;
  const out: number[] = [];
  for (let v = Math.ceil(min / step) * step; v <= max + 1e-9; v += step) out.push(Math.round(v * 1e6) / 1e6 + 0);
  return out;
}

/** Driven by a formula that gives numbers (a formula for a colour has nothing to plot). */
export const hasFormula = (p: Prop | undefined): boolean => !!p?.expression && (typeof p.value === "number" || Array.isArray(p.value));
/** Keyframes under a formula only matter when it reads them. */
export const readsKeyframes = (expression: string) => /\b(value|valueAtTime|loopOut|loopIn|wiggle)\b/.test(expression);
/** `rows` plus every other property a formula drives. */
export const withFormulas = (layer: Layer, rows: string[]) => [...rows, ...listProps(layer).filter(({ path, prop }) => hasFormula(prop) && !rows.includes(path)).map(({ path }) => path)];

export interface Formula {
  /** Seconds between samples. */
  step: number;
  values: AnimValue[];
  error?: string;
  keys?: FitKey[];
}
/** Keyframes that follow the formula (worked out once, when first needed). */
export const formulaKeys = (f: Formula): FitKey[] => (f.keys ??= fitKeyframes(f.values, f.step));
const MAX_SAMPLES = 6000;
// Projects are immutable, so every edit makes a new key and playback reuses the samples.
const formulaCache = new WeakMap<Project, Map<string, Formula>>();
/** What a formula produces over the whole comp, one sample per frame (fewer in very long comps). */
export function formulaFor(project: Project, comp: Composition, layer: Layer, path: string): Formula {
  let byPath = formulaCache.get(project);
  if (!byPath) formulaCache.set(project, (byPath = new Map()));
  const key = `${comp.id}|${layer.id}|${path}`;
  const known = byPath.get(key);
  if (known) return known;
  const frames = Math.max(1, Math.ceil(comp.duration * comp.fps - 1e-6));
  const n = Math.min(MAX_SAMPLES, frames);
  const f: Formula = { step: frames / comp.fps / n, values: [] };
  const p = getProp(layer, path)!;
  for (let i = 0; i <= n; i++) {
    const r = checkExpression(comp, layer.id, path, i * f.step, project.brand);
    if (r.error) f.error ??= r.error;
    f.values.push(r.value ?? rawValueAt(p, i * f.step)); // a broken formula renders as the plain value
  }
  byPath.set(key, f);
  return f;
}
export function formulaAt(c: Curve, f: Formula, t: number): number {
  const x = Math.min(f.values.length - 1, Math.max(0, t / f.step));
  const i = Math.floor(x);
  const a = part(c.kind, f.values[i]);
  return a + (part(c.kind, f.values[Math.min(i + 1, f.values.length - 1)]) - a) * (x - i);
}

export const hasCurve = (p: Prop | undefined): p is Prop => !!p && isAnimated(p);
