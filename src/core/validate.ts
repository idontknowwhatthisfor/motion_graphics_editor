/**
 * Shape checks for the Command API. The renderer trusts the project file
 * (a path point without handles makes it throw, which takes the editor's
 * viewer down with it), so nothing malformed may get past a command.
 */
import { makeCrop, makeDepthOfField, makeEffect, makeLayer, makeOffsetPath, makePerspective, makeRepeater } from "./factory";
import type { AnimValue, Ease, EffectKind, Layer } from "./types";

export class CommandError extends Error {}

type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj => typeof x === "object" && x !== null && !Array.isArray(x);
const isVec2 = (x: unknown) => Array.isArray(x) && x.length === 2 && x.every((n) => Number.isFinite(n));

function kindOf(v: unknown): "number" | "color" | "vec2" | "path" | "nothing usable" {
  if (typeof v === "number") return "number";
  if (typeof v === "string") return "color";
  if (Array.isArray(v)) return "vec2";
  return isObj(v) && "points" in v ? "path" : "nothing usable";
}

/** Check a vec2 that is not a Prop value (spatial tangents, layer.add options). */
export function checkVec2(v: unknown, where: string) {
  if (!isVec2(v)) throw new CommandError(`Value for ${where} must be [x, y]`);
}

/** Check that a new value is well formed and has the same kind as the property's current value. */
export function checkValueType(current: AnimValue, v: unknown, where: string) {
  const want = kindOf(current);
  const got = kindOf(v);
  if (want !== got) throw new CommandError(`Value for ${where} must be a ${want}, got ${got}`);
  checkValue(v, where);
}

function checkValue(v: unknown, where: string) {
  switch (kindOf(v)) {
    case "number":
      if (!Number.isFinite(v)) throw new CommandError(`Value for ${where} must be finite`);
      return;
    case "color":
      if (!/^#([0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(v as string)) throw new CommandError(`Colour for ${where} must be #rrggbb or #rrggbbaa`);
      return;
    case "vec2":
      return checkVec2(v, where);
    case "path": {
      const path = v as { closed?: unknown; points: unknown };
      if (typeof path.closed !== "boolean" || !Array.isArray(path.points))
        throw new CommandError(`Path for ${where} must be {closed: true|false, points: [{p, in, out}]}`);
      path.points.forEach((pt: unknown, i) => {
        for (const k of ["p", "in", "out"])
          if (!isObj(pt) || !isVec2(pt[k]))
            throw new CommandError(`Path for ${where}: point ${i + 1} needs "${k}" as [x, y]${k === "p" ? "" : " (use [0, 0] for a corner)"}`);
      });
      return;
    }
    default:
      throw new CommandError(`Value for ${where} must be a number, [x, y], a colour or a path`);
  }
}

export function checkEase(e: unknown, where: string) {
  if (isObj(e)) {
    if (e.kind === "linear" || e.kind === "hold") return;
    if (e.kind === "bezier" && ["x1", "y1", "x2", "y2"].every((k) => Number.isFinite(e[k]))) return;
  }
  throw new CommandError(`Easing for ${where} must be {kind: "linear"}, {kind: "hold"} or {kind: "bezier", x1, y1, x2, y2}`);
}

/** What a keyframe carries besides its value. */
export function checkKeyframeExtras(k: { ease?: unknown; spatialIn?: unknown; spatialOut?: unknown }, where: string) {
  if (k.ease !== undefined) checkEase(k.ease as Ease, where);
  for (const s of ["spatialIn", "spatialOut"] as const) if (k[s] !== undefined && k[s] !== null) checkVec2(k[s], `${where} ${s}`);
}

function checkProp(p: unknown, like: AnimValue | undefined, where: string) {
  if (!isObj(p) || !("value" in p)) throw new CommandError(`${where} is missing its value`);
  const check = (v: unknown) => (like === undefined ? checkValue(v, where) : checkValueType(like, v, where));
  check(p.value);
  if (p.expression !== undefined && typeof p.expression !== "string") throw new CommandError(`${where}: expression must be text`);
  if (p.keyframes === undefined) return;
  if (!Array.isArray(p.keyframes)) throw new CommandError(`${where}: keyframes must be a list`);
  for (const k of p.keyframes) {
    if (!isObj(k) || !Number.isFinite(k.t)) throw new CommandError(`${where}: every keyframe needs a time t`);
    check(k.v);
    checkEase(k.ease, where);
    checkKeyframeExtras(k, where);
  }
}

/** Every animatable value in `like` (a factory default) must be in `x`, with the same kind. */
function checkLike(x: unknown, like: Obj, where: string) {
  if (!isObj(x)) throw new CommandError(`${where || "Layer"} must be an object`);
  for (const [k, d] of Object.entries(like)) {
    const at = where ? `${where}.${k}` : k;
    if (k === "paint") checkPaint(x[k], at);
    else if (isObj(d) && "value" in d) checkProp(x[k], d.value as AnimValue, at);
    else if (isObj(d)) checkLike(x[k], d, at);
    else if (typeof d === "number" && x[k] !== undefined && !Number.isFinite(x[k])) throw new CommandError(`${at} must be a finite number`);
    else if (k === "text" && typeof x[k] !== "string") throw new CommandError("text must be text");
  }
}

function list(x: unknown, where: string): Obj[] {
  if (!Array.isArray(x) || !x.every(isObj)) throw new CommandError(`${where} must be a list of objects`);
  return x as Obj[];
}

function checkStops(stops: unknown, where: string) {
  const s = list(stops, where);
  if (!s.length) throw new CommandError(`${where} needs at least one colour`);
  s.forEach((st, i) => {
    if (!Number.isFinite(st.offset)) throw new CommandError(`${where}.${i}.offset must be a number from 0 to 1`);
    checkProp(st.color, "#000000", `${where}.${i}.color`);
  });
}

function checkPaint(p: unknown, where: string) {
  if (!isObj(p)) throw new CommandError(`${where} must be an object`);
  if (p.kind === "solid") return checkProp(p.color, "#000000", `${where}.color`);
  if (p.kind !== "linear" && p.kind !== "radial") throw new CommandError(`${where}.kind must be solid, linear or radial`);
  checkStops(p.stops, `${where}.stops`);
  checkProp(p.start, [0, 0], `${where}.start`);
  checkProp(p.end, [0, 0], `${where}.end`);
}

const EMPTY_PATH = { closed: false, points: [] };

/** Throw a CommandError when a layer holds something the renderer cannot draw. */
export function checkLayer(l: Layer) {
  const like = makeLayer(l.type, { width: 100, height: 100, duration: 1 });
  if (!like) throw new CommandError(`Unknown layer type: ${l.type}`);
  checkLike(l, like as unknown as Obj, "");
  list(l.masks ?? [], "masks").forEach((m, i) => {
    checkProp(m.path, EMPTY_PATH, `masks.${i}.path`);
    checkProp(m.opacity, 0, `masks.${i}.opacity`);
    checkProp(m.feather, 0, `masks.${i}.feather`);
  });
  list(l.effects ?? [], "effects").forEach((e, i) => {
    const d = makeEffect(e.kind as EffectKind, "x");
    if (!d) throw new CommandError(`Unknown effect: ${String(e.kind)}`);
    checkLike(e, d as unknown as Obj, `effects.${i}`);
    if (e.kind === "gradientOverlay") checkStops(e.stops, `effects.${i}.stops`);
  });
  if (l.crop) checkLike(l.crop, makeCrop() as unknown as Obj, "crop");
  if (l.type === "shape") {
    list(l.geometry, "geometry").forEach((g, i) => {
      const at = `geometry.${i}`;
      // Older files hold paths under other kind names (geometry.add took any); they draw as paths, so they stay editable.
      if (g.kind !== "rect" && g.kind !== "ellipse") return checkProp(g.path, EMPTY_PATH, `${at}.path`);
      checkProp(g.position, [0, 0], `${at}.position`);
      checkProp(g.size, [0, 0], `${at}.size`);
      if (g.kind === "rect") checkProp(g.roundness, 0, `${at}.roundness`);
    });
    if (l.repeater) checkLike(l.repeater, makeRepeater() as unknown as Obj, "repeater");
    if (l.offsetPath) checkLike(l.offsetPath, makeOffsetPath() as unknown as Obj, "offsetPath");
  }
  if (l.type === "precomp" && l.perspective) {
    checkLike(l.perspective, makePerspective() as unknown as Obj, "perspective");
    if (l.perspective.dof) checkLike(l.perspective.dof, makeDepthOfField() as unknown as Obj, "perspective.dof");
  }
  if (l.type === "text") {
    if (l.style.stroke) {
      checkProp(l.style.stroke.color, "#000000", "style.stroke.color");
      checkProp(l.style.stroke.width, 0, "style.stroke.width");
    }
    list(l.animators, "animators").forEach((a, i) => {
      const at = `animators.${i}`;
      checkLike(a.selector, { start: { value: 0 }, end: { value: 0 }, offset: { value: 0 } }, `${at}.selector`);
      if (!isObj(a.props)) throw new CommandError(`${at}.props must be an object`);
      for (const [k, p] of Object.entries(a.props)) if (p !== undefined) checkProp(p, undefined, `${at}.props.${k}`);
    });
  }
}
