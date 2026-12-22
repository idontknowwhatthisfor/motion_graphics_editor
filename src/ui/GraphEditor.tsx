/**
 * Curve panel (ED-07), laid out like DaVinci Resolve's keyframe curves: the
 * layer's properties on the left, each with its own coloured curve, and real
 * values over time on the right. It shares the timeline's zoom and scroll, so
 * the playhead and keyframes line up with the rows above.
 *
 * Every curve is scaled to the height by itself (a little further in than the
 * one before, so similar curves stay apart); the axis numbers belong
 * to the highlighted one. X and Y of a property share their keyframes and
 * easing (that is how the project format stores them).
 *
 * A property driven by a formula shows what the formula produces. If it also
 * has keyframes, those are drawn dashed underneath. Otherwise hollow points
 * mark where keyframes would go; dragging one turns the formula into them.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { EASE_PRESET_NAMES, easeName, easePreset, type EasePresetName } from "../core/easing";
import { rawValueAt } from "../core/interpolate";
import type { Command } from "../core/commands";
import { getProp } from "../core/props";
import type { Ease, Keyframe, Layer, Prop } from "../core/types";
import { asBezier, clampShift, curveAt, curvesFor, easeAtKeys, formulaAt, formulaFor, formulaKeys, gridLines, hasCurve, hasFormula, justBefore, keyValue, readsKeyframes, splitEase, withFormulas, withPart, type Curve, type KeyEase } from "./curves";
import { fmtVal, NAME_W, propLabel, rowsFor, snap } from "./Timeline";
import { activeComp, findLayer, getUI, run, setTime, setUI, snapTime, toast, useProject, useUI, type KeySel } from "./state";

const RULER = 18;
const PAD = 14;
/** More points than this (wiggle) would bury the curve; the Convert button still works. */
const MAX_GHOSTS = 80;
const round = (n: number, range: number) => {
  const s = range > 20 ? 10 : range > 2 ? 100 : 1000;
  return Math.round(n * s) / s + 0;
};

const EASE_BUTTONS: [KeyEase, string, string][] = [
  ["linear", "M2 14L14 2", "Linear: straight into and out of the keyframe"],
  ["in", "M2 14C5 5 8 2 14 2", "Ease in: slow down into the keyframe"],
  ["out", "M2 14C8 14 11 11 14 2", "Ease out: start slowly from the keyframe"],
  ["inOut", "M2 14C9 14 7 2 14 2", "Ease in and out"],
  ["hold", "M2 14H13V2", "Hold: stay still until the next keyframe"],
];

export function GraphEditor({ body }: { body: React.RefObject<HTMLDivElement> }) {
  const project = useProject();
  const graph = useUI((s) => s.graph)!;
  const keys = useUI((s) => s.keys);
  const time = useUI((s) => s.time);
  const zoom = useUI((s) => s.timelineZoom);
  const selection = useUI((s) => s.selection);
  const plotRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 800, h: 180 });
  const [scroll, setScroll] = useState(0);
  const [height, setHeight] = useState(250);
  const [splitScale, setSplitScale] = useState(false);
  const [box, setBox] = useState<null | { x0: number; y0: number; x1: number; y1: number }>(null);
  /** Value ranges held still while dragging, so the curve does not run away from the pointer. */
  const [frozen, setFrozen] = useState<null | Map<string, [number, number]>>(null);
  const comp = activeComp(project);

  useLayoutEffect(() => {
    const el = plotRef.current!;
    const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useLayoutEffect(() => {
    const b = body.current;
    if (!b) return;
    const sync = () => setScroll(b.scrollLeft);
    sync();
    b.addEventListener("scroll", sync);
    return () => b.removeEventListener("scroll", sync);
  }, [body, zoom]);
  // Scroll the timeline from here too; Cmd/Ctrl + wheel (or pinch) zooms around the pointer.
  useEffect(() => {
    const el = plotRef.current!;
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const b = body.current;
      if (!b) return;
      if (!e.ctrlKey && !e.metaKey) return void (b.scrollLeft += Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY);
      const z = getUI().timelineZoom;
      const nz = Math.min(1200, Math.max(20, z * Math.exp(-e.deltaY * 0.01)));
      const x = e.clientX - el.getBoundingClientRect().left;
      const t = (b.scrollLeft + x) / z;
      setUI({ timelineZoom: nz });
      requestAnimationFrame(() => (b.scrollLeft = t * nz - x));
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, [body]);

  // Follow the selected layer.
  const other = selection.length === 1 && selection[0] !== graph.layerId ? selection[0] : null;
  useEffect(() => {
    const l = other && findLayer(other);
    if (l) setUI({ graph: graphFor(l) });
  }, [other]);

  const layer = findLayer(graph.layerId, project);
  const curves = layer ? curvesFor(layer, withFormulas(layer, rowsFor(layer)), propLabel, splitScale) : [];
  const propOf = (c: Curve) => getProp(layer!, c.path)!;
  const formula = (c: Curve) => (hasFormula(propOf(c)) ? formulaFor(project, comp, layer!, c.path) : null);
  const isShown = (c: Curve) => {
    if (!graph.shown) return hasCurve(propOf(c)) || hasFormula(propOf(c));
    if (graph.shown.includes(c.id) || graph.shown.includes(c.path)) return true;
    // Scale switches between one curve and two; keep showing it when it does.
    return c.kind === "xy" ? graph.shown.some((s) => s.startsWith(`${c.path}|`)) : graph.shown.includes(`${c.path}|xy`);
  };
  const shown = curves.filter(isShown);
  const focus = shown.find((c) => c.id === graph.focus) ?? shown.find((c) => c.path === graph.path) ?? shown[0];
  const animated = shown.filter((c) => hasCurve(propOf(c)));

  const X = (t: number) => t * zoom - scroll;
  const T = (x: number) => (x + scroll) / zoom;

  const autoRange = (c: Curve): [number, number] => {
    const p = propOf(c);
    const k = p.keyframes ?? [];
    const f = formula(c);
    const vals = k.length ? k.map((_, i) => keyValue(c, k, i)) : f ? [] : [curveAt(c, p, 0)];
    if (f) f.values.forEach((_, i) => vals.push(formulaAt(c, f, i * f.step)));
    if (k.length > 1) for (let i = 0; i <= 200; i++) vals.push(curveAt(c, p, k[0].t + ((k[k.length - 1].t - k[0].t) * i) / 200));
    const lo = Math.min(...vals);
    const hi = Math.max(...vals);
    if (hi - lo > 1e-6) return [lo, hi];
    const pad = Math.max(1, Math.abs(lo) * 0.25);
    return [lo - pad, hi + pad];
  };
  const ranges = new Map(shown.map((c) => [c.id, frozen?.get(c.id) ?? autoRange(c)]));
  const top = RULER + PAD;
  const span = Math.max(20, size.h - top - PAD);
  // Each curve gets its own inset; filling the same height, similar curves would hide each other.
  const inset = (c: Curve) => Math.min(span / 4, (shown.findIndex((x) => x.id === c.id) % 6) * 11);
  const spanOf = (c: Curve) => span - 2 * inset(c);
  const Y = (c: Curve, v: number) => {
    const [lo, hi] = ranges.get(c.id)!;
    return top + inset(c) + (1 - (v - lo) / (hi - lo)) * spanOf(c);
  };
  const V = (c: Curve, y: number) => {
    const [lo, hi] = ranges.get(c.id)!;
    return lo + (1 - (y - top - inset(c)) / spanOf(c)) * (hi - lo);
  };
  const at = (e: { clientX: number; clientY: number }) => {
    const r = plotRef.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  const isSel = (c: Curve, kfId: string) => keys.some((k) => k.kfId === kfId && (!k.curve || k.curve === c.id));
  const dotKey = (c: Curve, kfId: string): KeySel => ({ layerId: layer!.id, path: c.path, kfId, curve: c.id });

  /** Follow the pointer until it is released; `move` starts after a few px. */
  const track = (e: React.PointerEvent, move: (p: { x: number; y: number }, ev: PointerEvent) => void, done?: (moved: boolean) => void) => {
    e.stopPropagation();
    e.preventDefault();
    (document.activeElement as HTMLElement | null)?.blur?.(); // so Delete reaches the keyframes, not a text box
    const s = at(e);
    let moved = false;
    const mv = (ev: PointerEvent) => {
      const p = at(ev);
      if (!moved && Math.hypot(p.x - s.x, p.y - s.y) < 3) return;
      moved = true;
      move(p, ev);
    };
    const up = () => {
      window.removeEventListener("pointermove", mv);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      done?.(moved);
    };
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };

  const dotDown = (e: React.PointerEvent, c: Curve, kf: Keyframe) => {
    if (e.button !== 0) return;
    const me = dotKey(c, kf.id);
    const was = isSel(c, kf.id);
    const sel = e.shiftKey ? (was ? keys.filter((k) => !(k.kfId === kf.id && (!k.curve || k.curve === c.id))) : [...keys, me]) : was ? keys : [me];
    setUI({ keys: sel, graph: { ...graph, path: c.path, focus: c.id } });
    if (layer!.locked || (e.shiftKey && was)) return e.stopPropagation();
    track(e, keyMover(e, layer!, sel, kf, `curve-${Date.now()}`), () => setFrozen(null));
  };

  /** Moves the selected keyframes of `l` with the pointer, led by `kf`. */
  const keyMover = (e: React.PointerEvent, l: Layer, sel: KeySel[], kf: Keyframe, coalesceKey: string) => {
    const s = at(e);
    const held = new Map(ranges);
    // What each property's keyframes were when the drag began, and which curves of them move.
    const props = [...new Set(sel.filter((k) => k.layerId === l.id).map((k) => k.path))].map((path) => {
      const kfs = getProp(l, path)?.keyframes ?? [];
      const ids = new Set(sel.filter((k) => k.path === path).map((k) => k.kfId));
      return { path, kfs, ids, curves: shown.filter((x) => x.path === path) };
    });
    const frame = 1 / comp.fps;
    return (p: { x: number; y: number }, ev: PointerEvent) => {
      setFrozen(held);
      let dx = p.x - s.x;
      let dy = p.y - s.y;
      if (Math.abs(dx) < 5) dx = 0; // a drag up or down should not slip in time
      if (ev.shiftKey) Math.abs(dx) > Math.abs(dy) ? (dy = 0) : (dx = 0);
      let dt = dx ? snap(kf.t + dx / zoom, comp, zoom, undefined, !ev.altKey) - kf.t : 0;
      for (const q of props) dt = clampShift(q.kfs, q.ids, dt, frame, comp.duration);
      const cmds: Command[] = [];
      for (const q of props)
        for (const k of q.kfs) {
          if (!q.ids.has(k.id)) continue;
          let v = k.v;
          for (const x of q.curves) {
            if (x.kind === "progress" || !dy || !sel.some((m) => m.kfId === k.id && (!m.curve || m.curve === x.id))) continue;
            const [lo, hi] = held.get(x.id)!;
            const from = keyValue(x, [k], 0);
            v = withPart(x, v, round(from - (dy / spanOf(x)) * (hi - lo), hi - lo));
          }
          cmds.push({ type: "keyframe.update", layerId: l.id, path: q.path, keyframeId: k.id, t: k.t + dt, v });
        }
      if (cmds.length) run(cmds, { coalesceKey, label: "Edit keyframes" });
    };
  };

  /** Replace a formula by keyframes that follow it. Returns their ids, in time order. */
  const convert = (c: Curve, coalesceKey?: string): string[] | null => {
    const f = formula(c);
    if (!f || f.error || layer!.locked) return null;
    const r = run(
      [
        { type: "prop.setKeyframes", layerId: layer!.id, path: c.path, keyframes: formulaKeys(f) },
        { type: "prop.setExpression", layerId: layer!.id, path: c.path, expression: null },
      ],
      { coalesceKey, label: "Formula to keyframes" },
    );
    if (!r.ok) return null;
    const ids = (r.results[0] as { keyframeIds: string[] }).keyframeIds;
    toast(`${propLabel(c.path)} now has ${ids.length} keyframe${ids.length === 1 ? "" : "s"} instead of its formula. Cmd+Z brings the formula back.`);
    return ids;
  };
  /** Points to grab on a formula curve: where its keyframes would go. */
  const ghosts = (c: Curve) => {
    const f = formula(c);
    if (!f || f.error || layer!.locked || hasCurve(propOf(c))) return [];
    const k = formulaKeys(f);
    return k.length <= MAX_GHOSTS ? k : [];
  };
  const ghostDown = (e: React.PointerEvent, c: Curve, i: number) => {
    if (e.button !== 0) return;
    setUI({ graph: { ...graph, path: c.path, focus: c.id, shown: shown.map((x) => x.id) } });
    const coalesceKey = `curve-${Date.now()}`; // converting and moving are one undo step
    let move: ReturnType<typeof keyMover> | null = null;
    let failed = false;
    track(
      e,
      (p, ev) => {
        if (!move && !failed) {
          const ids = convert(c, coalesceKey);
          const l = findLayer(layer!.id);
          const kf = ids && l && getProp(l, c.path)?.keyframes?.find((k) => k.id === ids[i]);
          if (!kf) return void (failed = true);
          const sel = [dotKey(c, kf.id)];
          setUI({ keys: sel });
          move = keyMover(e, l, sel, kf, coalesceKey);
        }
        move?.(p, ev);
      },
      () => setFrozen(null),
    );
  };

  const handleDown = (e: React.PointerEvent, c: Curve, a: Keyframe, b: Keyframe, va: number, vb: number, which: 1 | 2) => {
    if (e.button !== 0 || layer!.locked) return;
    const base = asBezier(a.ease);
    const held = new Map(ranges);
    const coalesceKey = `ease-${Date.now()}`;
    track(
      e,
      (p) => {
        setFrozen(held);
        const r = (n: number) => Math.round(n * 1000) / 1000;
        const tx = r(Math.min(1, Math.max(0, (T(p.x) - a.t) / (b.t - a.t))));
        const ty = r((V(c, p.y) - va) / (vb - va));
        const ease: Ease = which === 1 ? { ...base, x1: tx, y1: ty } : { ...base, x2: tx, y2: ty };
        run({ type: "keyframe.setEase", layerId: layer!.id, path: c.path, keyframeIds: [a.id], ease }, { coalesceKey, label: "Edit easing" });
      },
      () => setFrozen(null),
    );
  };

  /** Add a keyframe that leaves the curve's shape as it is. */
  const addOnCurve = (path: string, t: number, coalesceKey?: string) => {
    const p = getProp(findLayer(layer!.id)!, path)!;
    const k = p.keyframes ?? [];
    const i = k.findIndex((a, n) => a.t < t && k[n + 1]?.t > t);
    const add = { type: "keyframe.add" as const, layerId: layer!.id, path, t };
    if (i < 0 || k[i].spatialOut || k[i + 1].spatialIn) return run(add, { coalesceKey });
    const [first, second] = splitEase(k[i].ease, (t - k[i].t) / (k[i + 1].t - k[i].t));
    return run(
      [
        { ...add, v: rawValueAt(p, t), ease: second },
        { type: "keyframe.update", layerId: layer!.id, path, keyframeId: k[i].id, ease: first },
      ],
      { coalesceKey },
    );
  };
  const onFrame = (p: Prop, t: number) => p.keyframes?.find((k) => Math.abs(k.t - t) < 0.5 / comp.fps);
  /** A keyframe under a formula that never reads keyframes would do nothing, so the formula becomes keyframes first. */
  const mustConvert = (p: Prop) => !!p.expression && hasFormula(p) && !readsKeyframes(p.expression);
  /** Add a keyframe on the curve, unless converting already put one there. False = the formula cannot be converted. */
  const convertAndAdd = (c: Curve, t: number) => {
    const key = `convert-${Date.now()}`;
    if (!convert(c, key)) return toast("This formula has an error; fix it with = in the Inspector first.", "error"), false;
    if (!onFrame(getProp(findLayer(layer!.id)!, c.path)!, t)) addOnCurve(c.path, t, key);
    return true;
  };
  const toggleHere = (c: Curve) => {
    if (layer!.locked) return;
    if (mustConvert(propOf(c))) return void convertAndAdd(c, time);
    const here = onFrame(propOf(c), time);
    if (here) run({ type: "keyframe.remove", layerId: layer!.id, path: c.path, keyframeIds: [here.id] });
    else addOnCurve(c.path, time);
  };

  const doubleClick = (e: React.MouseEvent) => {
    if (!layer || layer.locked || !focus) return;
    const { x, y } = at(e);
    if (y < RULER) return;
    const t = snapTime(T(x));
    const near = shown
      .map((c) => ({ c, d: Math.abs(Y(c, mustConvert(propOf(c)) ? formulaAt(c, formula(c)!, t) : curveAt(c, propOf(c), t)) - y) }))
      .sort((a, b) => a.d - b.d)[0];
    const onCurve = near.d < 9;
    const c = onCurve ? near.c : focus;
    const p = propOf(c);
    if (mustConvert(p)) {
      if (!onCurve || !convertAndAdd(c, t)) return;
    } else if (onFrame(p, t)) return;
    else if (onCurve || c.kind === "progress") addOnCurve(c.path, t);
    else {
      const [lo, hi] = ranges.get(c.id)!;
      run({ type: "keyframe.add", layerId: layer.id, path: c.path, t, v: withPart(c, rawValueAt(p, t), round(V(c, y), hi - lo)) });
    }
    const made = onFrame(getProp(findLayer(layer.id)!, c.path)!, t);
    setUI({ keys: made ? [dotKey(c, made.id)] : [], graph: { ...graph, path: c.path, focus: c.id } });
  };

  const backgroundDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    const s = at(e);
    if (s.y < RULER) {
      setTime(T(s.x));
      return track(e, (p) => setTime(T(p.x)));
    }
    const keep = e.shiftKey ? keys : [];
    let hit: KeySel[] = [];
    // No preventDefault/stop here beyond track(): double-click still reaches the plot.
    track(
      e,
      (p) => {
        const b = { x0: Math.min(s.x, p.x), x1: Math.max(s.x, p.x), y0: Math.min(s.y, p.y), y1: Math.max(s.y, p.y) };
        hit = animated.flatMap((c) =>
          propOf(c).keyframes!.flatMap((k, i, all) => {
            const [x, y] = [X(k.t), Y(c, keyValue(c, all, i))];
            return x >= b.x0 && x <= b.x1 && y >= b.y0 && y <= b.y1 ? [dotKey(c, k.id)] : [];
          }),
        );
        setBox(b);
        setUI({ keys: [...keep, ...hit] });
      },
      (moved) => {
        setBox(null);
        if (!moved) setUI({ keys: keep });
      },
    );
  };

  /** The selected keyframes of this layer by property, or every keyframe on show when none is selected. */
  const picked = () => {
    const mine = keys.filter((k) => k.layerId === graph.layerId && shown.some((c) => c.path === k.path));
    const paths = [...new Set((mine.length ? mine : animated).map((k) => k.path))];
    return paths.map((path) => ({
      path,
      kfs: getProp(layer!, path)?.keyframes ?? [],
      ids: new Set(mine.length ? mine.filter((k) => k.path === path).map((k) => k.kfId) : getProp(layer!, path)?.keyframes?.map((k) => k.id)),
    }));
  };
  const nPicked = new Set(keys.filter((k) => k.layerId === graph.layerId && shown.some((c) => c.path === k.path)).map((k) => k.kfId)).size;
  const setKeyEase = (mode: KeyEase) => {
    const cmds = picked().flatMap(({ path, kfs, ids }) => easeAtKeys(kfs, ids, mode).map((c) => ({ type: "keyframe.setEase" as const, layerId: graph.layerId, path, keyframeIds: [c.id], ease: c.ease })));
    if (cmds.length) run(cmds, { label: "Ease keyframes" });
  };
  const setPreset = (name: EasePresetName) => {
    const cmds = picked().map(({ path, ids }) => ({ type: "keyframe.setEase" as const, layerId: graph.layerId, path, keyframeIds: [...ids], ease: easePreset(name) }));
    if (cmds.length) run(cmds, { label: "Ease keyframes" });
  };
  const fit = () => {
    const ts = animated.flatMap((c) => propOf(c).keyframes!.map((k) => k.t));
    const [a, b] = ts.length > 1 ? [Math.min(...ts), Math.max(...ts)] : [0, comp.duration];
    const z = Math.min(1200, Math.max(20, (size.w - 60) / Math.max(1 / comp.fps, b - a)));
    setUI({ timelineZoom: z });
    requestAnimationFrame(() => body.current && (body.current.scrollLeft = a * z - 30));
  };
  const jump = (p: Prop, dir: 1 | -1) => {
    const ts = (p.keyframes ?? []).map((k) => k.t).filter((t) => (dir > 0 ? t > time + 1e-4 : t < time - 1e-4));
    if (ts.length) setTime(dir > 0 ? Math.min(...ts) : Math.max(...ts));
  };
  const resize = (e: React.PointerEvent) => {
    const y0 = e.clientY;
    const room = (plotRef.current!.closest(".timeline")?.clientHeight ?? 500) - 130;
    track(e, (_p, ev) => setHeight(Math.max(140, Math.min(room, height + y0 - ev.clientY))));
  };

  // ---------- drawing ----------
  const curvePath = (c: Curve) => {
    const p = propOf(c);
    const ts = new Set<number>();
    for (let x = 0; x <= size.w; x += 3) ts.add(T(x));
    p.keyframes?.forEach((k, i, all) => {
      ts.add(k.t);
      if (all[i - 1]?.ease.kind === "hold") ts.add(justBefore(k.t));
    });
    return [...ts]
      .filter((t) => X(t) >= -5 && X(t) <= size.w + 5)
      .sort((a, b) => a - b)
      .map((t, i) => `${i ? "L" : "M"}${X(t).toFixed(1)} ${Y(c, curveAt(c, p, t)).toFixed(1)}`)
      .join("");
  };
  const formulaPath = (c: Curve) => {
    const f = formula(c);
    if (!f) return "";
    const ts = [T(0), T(size.w)];
    // Every sample when they are far apart, else one per 2 px.
    const skip = Math.max(1, Math.round(2 / (f.step * zoom)));
    for (let i = 0; i < f.values.length; i += skip) if (i * f.step > ts[0] && i * f.step < ts[1]) ts.push(i * f.step);
    return ts
      .sort((a, b) => a - b)
      .map((t, i) => `${i ? "L" : "M"}${X(t).toFixed(1)} ${Y(c, formulaAt(c, f, t)).toFixed(1)}`)
      .join("");
  };
  const driven = focus && hasFormula(propOf(focus)) ? propOf(focus).expression! : null;
  const broken = focus && driven ? formula(focus)!.error : undefined;
  const handles = (c: Curve) => {
    const k = propOf(c).keyframes ?? [];
    return k.slice(0, -1).map((a, i) => {
      const b = k[i + 1];
      const va = keyValue(c, k, i);
      const vb = keyValue(c, k, i + 1);
      const want = nPicked ? isSel(c, a.id) || isSel(c, b.id) : animated.length === 1 || c.id === focus?.id;
      if (!want || a.ease.kind === "hold" || Math.abs(vb - va) < 1e-9) return null; // a flat stretch has no shape to edit
      const e = asBezier(a.ease);
      const P = (x: number, y: number): [number, number] => [X(a.t + (b.t - a.t) * x), Y(c, va + (vb - va) * y)];
      return ([1, 2] as const).map((n) => {
        const from = n === 1 ? P(0, 0) : P(1, 1);
        const h = n === 1 ? P(e.x1, e.y1) : P(e.x2, e.y2);
        return (
          <g key={`${a.id}${n}`}>
            <line x1={from[0]} y1={from[1]} x2={h[0]} y2={h[1]} className="g-tan" />
            <circle cx={h[0]} cy={h[1]} r={4.5} className="g-handle" style={{ stroke: c.color }} data-ease={n} onPointerDown={(ev) => handleDown(ev, c, a, b, va, vb, n)}>
              <title>{`${easeName(a.ease)}${c.kind === "x" || c.kind === "y" ? " · X and Y share their easing" : ""}`}</title>
            </circle>
          </g>
        );
      });
    });
  };
  const order = focus ? [...shown.filter((c) => c !== focus), focus] : shown; // the highlighted curve on top
  const ticks: number[] = [];
  const step = [1 / comp.fps, 0.5, 1, 2, 5, 10, 30, 60].find((s) => s * zoom >= 48) ?? 60;
  for (let t = Math.max(0, Math.floor(T(0) / step) * step); t <= Math.min(comp.duration, T(size.w)); t += step) ticks.push(t);

  return (
    <div className="graph" style={{ height }} data-testid="graph-editor">
      <div className="graph-resize" title="Drag to resize" onPointerDown={resize} />
      <div className="graph-head">
        <strong>Curves · {layer?.name}</strong>
        <span className={`small g-hint ${broken ? "error" : "muted"}`} title={driven ?? undefined}>{broken ? `Formula error: ${broken}` : driven && !nPicked ? `${focus!.label} follows a formula${ghosts(focus!).length ? "; drag a point to turn it into keyframes" : ""}` : nPicked ? `${nPicked} keyframe${nPicked > 1 ? "s" : ""} selected` : "Double-click to add a keyframe"}</span>
        {driven && !broken && !layer?.locked && (
          <button data-testid="convert-formula" title="Replace the formula with keyframes that follow the same curve" onClick={() => convert(focus!)}>To keyframes</button>
        )}
        <span className="spacer" />
        <span className="g-ease">
          {EASE_BUTTONS.map(([mode, d, title]) => (
            <button key={mode} title={title} data-ease-button={mode} disabled={!animated.length} onClick={() => setKeyEase(mode)}>
              <svg width="16" height="16"><path d={d} /></svg>
            </button>
          ))}
        </span>
        <select value="" title="Curve for the stretch after each selected keyframe" disabled={!animated.length} onChange={(e) => setPreset(e.target.value as EasePresetName)}>
          <option value="" disabled>More curves…</option>
          {EASE_PRESET_NAMES.map((n) => (
            <option key={n} value={n}>{n}</option>
          ))}
        </select>
        <button title="Zoom the timeline to these keyframes" onClick={fit}>Fit</button>
        <button onClick={() => setUI({ graph: null })}>Close</button>
      </div>
      <div className="graph-body">
        <div className="g-list" style={{ width: NAME_W }}>
          {curves.map((c) => {
            const p = propOf(c);
            const on = isShown(c);
            return (
              <div key={c.id} className={`g-row ${c === focus ? "focus" : ""}`} data-curve={c.id}>
                <button
                  className="g-dot"
                  title={on ? "Hide this curve" : "Show this curve"}
                  aria-pressed={on}
                  style={{ borderColor: c.color, background: on ? c.color : "none" }}
                  onClick={() => setUI({ graph: { ...graph, shown: on ? shown.filter((x) => x !== c).map((x) => x.id) : [...shown.map((x) => x.id), c.id] } })}
                />
                <span className={`g-name ${hasCurve(p) || hasFormula(p) ? "" : "muted"}`} title="Show only this curve" onClick={() => setUI({ graph: { ...graph, path: c.path, focus: c.id, shown: [c.id] } })}>
                  {c.label}
                  {p.expression && <em className="g-formula" title={p.expression}>formula</em>}
                </span>
                {c.path === "transform.scale" && c.kind !== "y" && (c.kind === "xy" || splitScale) && (
                  <button className="g-split" title={c.kind === "xy" ? "Edit X and Y separately" : "Edit X and Y together when they are equal"} onClick={() => (setSplitScale(c.kind === "xy"), setUI({ keys: [] }))}>
                    {c.kind === "xy" ? "X=Y" : "X|Y"}
                  </button>
                )}
                <span className="pval">{c.kind === "progress" ? fmtVal(rawValueAt(p, time)) : fmtVal(hasFormula(p) ? formulaAt(c, formula(c)!, time) : curveAt(c, p, time))}</span>
                <button title="Previous keyframe" onClick={() => jump(p, -1)}>‹</button>
                <button className={onFrame(p, time) ? "on" : ""} title="Add or remove a keyframe at the playhead" onClick={() => toggleHere(c)}>◆</button>
                <button title="Next keyframe" onClick={() => jump(p, 1)}>›</button>
              </div>
            );
          })}
        </div>
        <div className="g-plot" ref={plotRef} onPointerDown={backgroundDown} onDoubleClick={doubleClick}>
          <svg width={size.w} height={size.h}>
            <rect x={0} y={0} width={size.w} height={RULER} className="g-ruler" />
            {ticks.map((t) => (
              <g key={t.toFixed(4)}>
                <line x1={X(t)} x2={X(t)} y1={RULER - 5} y2={size.h} className="g-tick" />
                <text x={X(t) + 3} y={12} className="g-label">{step < 0.5 ? `${Math.round(t * comp.fps)}f` : `${Math.round(t * 10) / 10}s`}</text>
              </g>
            ))}
            {focus && focus.kind !== "progress" &&
              gridLines(V(focus, size.h - 4), V(focus, RULER + 4)).map((v) => (
                <g key={v}>
                  <line x1={0} x2={size.w} y1={Y(focus, v)} y2={Y(focus, v)} className="g-grid" />
                  <text x={4} y={Y(focus, v) - 3} className="g-label" style={{ fill: focus.color }}>{v}</text>
                </g>
              ))}
            {order.map((c) => formula(c) && <path key={`f${c.id}`} d={formulaPath(c)} className={`g-curve ${c === focus ? "" : "dim"}`} style={{ stroke: c.color }} data-formula-path={c.id} />)}
            {order.map((c) => (!formula(c) || hasCurve(propOf(c))) && (
              <path key={c.id} d={curvePath(c)} className={`g-curve ${hasCurve(propOf(c)) && !formula(c) ? "" : "still"} ${c === focus ? "" : "dim"}`} style={{ stroke: c.color }} data-curve-path={c.id} />
            ))}
            <line x1={X(time)} x2={X(time)} y1={0} y2={size.h} className="g-playhead" />
            {order.map((c) => (
              <g key={c.id}>
                {handles(c)}
                {ghosts(c).map((k, i) => {
                  const [x, y] = [X(k.t), Y(c, formulaAt(c, formula(c)!, k.t))];
                  return (
                    <path
                      key={`g${i}`}
                      d={`M${x} ${y - 6}L${x + 6} ${y}L${x} ${y + 6}L${x - 6} ${y}Z`}
                      className="g-kf g-ghost"
                      style={{ stroke: c.color }}
                      data-ghost={`${c.id}#${i}`}
                      onPointerDown={(e) => ghostDown(e, c, i)}
                      onDoubleClick={(e) => e.stopPropagation()}
                    >
                      <title>Drag to turn the formula into keyframes</title>
                    </path>
                  );
                })}
                {propOf(c).keyframes?.map((k, i, all) => {
                  const [x, y] = [X(k.t), Y(c, keyValue(c, all, i))];
                  return (
                    <path
                      key={k.id}
                      d={`M${x} ${y - 6}L${x + 6} ${y}L${x} ${y + 6}L${x - 6} ${y}Z`}
                      className={`g-kf ${isSel(c, k.id) ? "sel" : ""}`}
                      style={{ fill: c.color }}
                      data-key={`${c.id}#${i}`}
                      onPointerDown={(e) => dotDown(e, c, k)}
                      onDoubleClick={(e) => e.stopPropagation()}
                    >
                      <title>{`${c.label}: ${c.kind === "progress" ? fmtVal(k.v) : fmtVal(keyValue(c, all, i))} at ${k.t.toFixed(2)} s`}</title>
                    </path>
                  );
                })}
              </g>
            ))}
            {box && <rect x={box.x0} y={box.y0} width={box.x1 - box.x0} height={box.y1 - box.y0} className="ov-rubber" />}
          </svg>
          {!animated.length && !shown.some((c) => formula(c)) && <div className="g-empty muted">{shown.length ? "Not animated yet. Double-click here, or press ◆, to add a keyframe." : "Turn on a property on the left to see its curve."}</div>}
        </div>
      </div>
    </div>
  );
}

/** Open the panel on everything this layer animates, or on its position when nothing is animated. */
export function graphFor(layer: Layer): { layerId: string; path: string; shown: string[] | null } {
  const first = withFormulas(layer, rowsFor(layer)).find((p) => hasCurve(getProp(layer, p)) || hasFormula(getProp(layer, p)));
  return { layerId: layer.id, path: first ?? "transform.position", shown: first ? null : ["transform.position"] };
}
