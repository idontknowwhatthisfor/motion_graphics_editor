import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { evaluateComposition, withExpressions, worldMatrix as plainWorldMatrix } from "../core/evaluate";
import { apply, invert, type Mat } from "../core/geometry";
import { isAnimated, rawValueAt, valueAt as plainValueAt } from "../core/interpolate";
import type { AnimValue, Composition, Layer, PathData, PathPoint, Project, Prop, Vec2 } from "../core/types";
import { readsKeyframes } from "./curves";
import { SvgRenderer } from "../render/renderer";
import { assetUrl } from "./api";
import { anchorShift, bounds, boxPoint, CORNERS, hasAncestorIn, isUpright, isUsable, roundAngle, SCALE_HANDLES, scaleTo, snapAxis, stops, turn, type Box } from "./handles";
import { activeComp, editor, findLayer, run, setUI, toast, useProject, useUI } from "./state";

const PAD = 40;
/** How close (screen px) a drag must come to snap, and how far it must go to count as a drag. */
const SNAP = 6;
const DRAG_START = 3;
/** The picture stands still after this long without a change (ms). */
const SETTLE = 150;

// The viewer's box, handles and snapping must sit where the layer is drawn, formulas included.
// (Outside rendering, valueAt and worldMatrix leave expressions out.)
const worldMatrix = (comp: Composition, l: Layer, t: number): Mat => withExpressions(comp, editor.project.brand, () => plainWorldMatrix(comp, l, t));
const valueAt = <T extends AnimValue>(comp: Composition, p: Prop<T>, t: number): T => withExpressions(comp, editor.project.brand, () => plainValueAt(p, t));
/** A formula that never reads the property's own value: dragging would change nothing on screen. */
const fixedByFormula = (p: Prop<Vec2>) => !!p.expression && !readsKeyframes(p.expression);

function parentMatrix(p: Project, layerId: string, t: number): Mat {
  const comp = activeComp(p);
  const l = comp.layers.find((x) => x.id === layerId);
  if (!l?.parentId) return [1, 0, 0, 1, 0, 0];
  const parent = comp.layers.find((x) => x.id === l.parentId);
  return parent ? worldMatrix(comp, parent, t) : [1, 0, 0, 1, 0, 0];
}

export function Viewer() {
  const project = useProject();
  const time = useUI((s) => s.time);
  const selection = useUI((s) => s.selection);
  const tool = useUI((s) => s.tool);
  const previewBefore = useUI((s) => s.previewBefore);
  const showReference = useUI((s) => s.showReference);
  const playing = useUI((s) => s.playing);
  /** Share of the full resolution to draw at (see pace.ts). */
  const level = useUI((s) => (s.playing ? s.playbackLevel : 1));
  const wrapRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const rendererRef = useRef<SvgRenderer | null>(null);
  const [size, setSize] = useState({ w: 800, h: 450 });
  const [, force] = useState(0);
  const comp = activeComp(project);
  const scale = Math.min((size.w - PAD * 2) / comp.width, (size.h - PAD * 2) / comp.height);

  useLayoutEffect(() => {
    const el = wrapRef.current!;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useLayoutEffect(() => {
    rendererRef.current = new SvgRenderer(stageRef.current!);
    return () => rendererRef.current?.destroy();
  }, []);

  const shown = useMemo(() => (previewBefore ? editor.projectBefore(previewBefore) : project), [project, previewBefore]);
  // Before the browser paints: at a lower level the stage below changes size together with the picture.
  useLayoutEffect(() => {
    const r = rendererRef.current;
    if (!r) return;
    const scene = evaluateComposition(shown, activeComp(shown), time, { includeReference: showReference, assetUrl });
    const draw = (quick: boolean) => {
      r.options = level < 1 ? { shown: scale * level, size: scale * level } : quick ? { shown: scale } : {};
      r.render(scene);
    };
    draw(true);
    force((n) => n + 1); // overlay needs fresh bboxes
    if (playing) return;
    // Quick while playing, scrubbing and dragging; at its finest once it stands still.
    const settled = setTimeout(() => draw(false), SETTLE);
    return () => clearTimeout(settled);
  }, [shown, time, showReference, scale, playing, level]);

  const ox = (size.w - comp.width * scale) / 2;
  const oy = (size.h - comp.height * scale) / 2;
  const toComp = (e: { clientX: number; clientY: number }): Vec2 => {
    const r = wrapRef.current!.getBoundingClientRect();
    return [(e.clientX - r.left - ox) / scale, (e.clientY - r.top - oy) / scale];
  };

  // ---------- pen tool state ----------
  const [pen, setPen] = useState<PathPoint[]>([]);
  useEffect(() => {
    if (tool !== "pen") setPen([]);
  }, [tool]);
  const finishPen = (closed: boolean) => {
    if (pen.length < 2) return setPen([]);
    const path: PathData = { closed, points: pen };
    const r = run({ type: "layer.add", layerType: "shape", opts: { name: closed ? "Pen shape" : "Pen path", position: [0, 0] } });
    if (r.ok) {
      const id = (r.results[0] as { layerId: string }).layerId;
      const l = findLayer(id);
      if (l?.type === "shape") {
        run(
          [
            { type: "layer.update", layerId: id, patch: { fill: { enabled: closed }, stroke: { enabled: !closed } } },
            { type: "geometry.add", layerId: id, kind: "path", id: `geo_pen${Date.now().toString(36)}` },
            { type: "geometry.remove", layerId: id, geometryId: l.geometry[0].id },
          ],
          { coalesceKey: `pen-${id}` },
        );
        const g = findLayer(id);
        if (g?.type === "shape") run({ type: "prop.set", layerId: id, path: `geometry.${g.geometry[0].id}.path`, value: path }, { coalesceKey: `pen-${id}` });
        setUI({ selection: [id], tool: "select" });
      }
    }
    setPen([]);
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (tool !== "pen" || !pen.length) return;
      if (e.key === "Enter") finishPen(false);
      if (e.key === "Escape") setPen([]);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // ---------- pointer handling ----------
  const drag = useRef<null | { kind: string; start: Vec2; data: any }>(null);
  const [rubber, setRubber] = useState<null | [Vec2, Vec2]>(null);
  const [snapLines, setSnapLines] = useState<{ x?: number; y?: number }>({});
  const [readout, setReadout] = useState("");

  /** A layer's upright box in composition pixels at the current time. */
  const worldBox = (id: string): Box | null => {
    const l = findLayer(id);
    const bb = rendererRef.current?.layerBBox(id);
    if (!l || !bb) return null;
    const m = worldMatrix(activeComp(), l, timeRef.current);
    return bounds(CORNERS.map((f) => apply(m, boxPoint(bb, f))));
  };
  /** Lines to snap to: the frame's edges and centre, and those of every layer that is not moving along. */
  const snapTargets = (moving: string[]): [number[], number[]] => {
    const c = activeComp();
    const boxes: Box[] = [{ x: 0, y: 0, width: c.width, height: c.height }];
    for (const l of c.layers) {
      if (moving.includes(l.id) || hasAncestorIn(c, l.id, moving)) continue;
      const b = worldBox(l.id);
      if (b) boxes.push(b);
    }
    return [boxes.flatMap((b) => stops(b, 0)), boxes.flatMap((b) => stops(b, 1))];
  };

  /** Start dragging a scale, rotate or anchor handle of one layer. */
  const startHandle = (e: React.PointerEvent, kind: "scale" | "rotate" | "anchor", id: string, f: Vec2 = [0.5, 0.5]) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    const l = findLayer(id);
    const box = rendererRef.current?.layerBBox(id);
    if (!l || !box) return;
    const t = timeRef.current;
    const tr = l.transform;
    const used = kind === "scale" ? [tr.scale] : kind === "rotate" ? [tr.rotation] : [tr.anchor, tr.position];
    if (used.some((p) => p.expression)) return toast("An expression drives this property; change it in the Inspector", "error");
    if (kind === "anchor" && isAnimated(tr.anchor)) return toast("The anchor point is animated; change its keyframes in the Inspector", "error");
    // The viewer (not the handle) captures, so the drag survives handles being redrawn.
    wrapRef.current!.setPointerCapture(e.pointerId);
    const start = toComp(e);
    const parent = parentMatrix(editor.project, id, t);
    drag.current = {
      kind,
      start,
      data: {
        id,
        f,
        box,
        matrix: worldMatrix(activeComp(), l, t),
        parentInv: invert(parent),
        anchor: valueAt(activeComp(), tr.anchor, t),
        position: valueAt(activeComp(), tr.position, t),
        scale: valueAt(activeComp(), tr.scale, t),
        rotation: valueAt(activeComp(), tr.rotation, t),
        pos: tr.position,
        last: start,
        turned: 0,
        targets: kind === "scale" ? snapTargets([id]) : null,
        key: `${kind}-${Date.now()}`,
      },
    };
  };

  const hitLayer = (e: React.PointerEvent): string | null => {
    const els = document.elementsFromPoint(e.clientX, e.clientY);
    for (const el of els) {
      const g = (el as Element).closest?.("[data-layer]");
      if (g && stageRef.current?.contains(g)) {
        const id = g.getAttribute("data-layer")!;
        const l = findLayer(id);
        if (l && !l.locked) return id;
      }
    }
    return null;
  };

  const onDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    (e.target as Element).setPointerCapture?.(e.pointerId);
    const p = toComp(e);
    if (tool === "select" || tool === "anchor") {
      const id = hitLayer(e);
      if (!id) {
        setUI({ selection: [] });
        return;
      }
      if (tool === "anchor") return setUI({ selection: [id] });
      const sel = e.shiftKey ? (selection.includes(id) ? selection.filter((s) => s !== id) : [...selection, id]) : selection.includes(id) ? selection : [id];
      setUI({ selection: sel });
      // A layer whose parent is selected too already moves with it.
      const moving = sel.filter((lid) => !findLayer(lid)?.locked && !hasAncestorIn(activeComp(), lid, sel));
      const free = moving.filter((lid) => !fixedByFormula(findLayer(lid)!.transform.position));
      const boxes = sel.map(worldBox).filter((b): b is Box => !!b);
      const start = free.map((lid) => {
        const l = findLayer(lid)!;
        return { id: lid, pos: rawValueAt(l.transform.position, timeRef.current), inv: invert(parentMatrix(editor.project, lid, timeRef.current)) };
      });
      drag.current = {
        kind: "move",
        start: p,
        data: {
          start,
          stuck: moving.length - free.length,
          key: `move-${Date.now()}`,
          box: boxes.length ? bounds(boxes.flatMap((b) => CORNERS.map((f) => boxPoint(b, f)))) : null,
          targets: snapTargets(sel),
        },
      };
    } else if (tool === "rect" || tool === "ellipse") {
      drag.current = { kind: "create", start: p, data: null };
      setRubber([p, p]);
    } else if (tool === "text") {
      const text = window.prompt("Text", "Title");
      if (text) {
        const r = run({ type: "layer.add", layerType: "text", opts: { text, position: [Math.round(p[0]), Math.round(p[1])] } });
        if (r.ok) setUI({ selection: [(r.results[0] as { layerId: string }).layerId], tool: "select" });
      }
    } else if (tool === "pen") {
      if (pen.length > 2 && Math.hypot(p[0] - pen[0].p[0], p[1] - pen[0].p[1]) < 10 / scale) return finishPen(true);
      setPen([...pen, { p: [Math.round(p[0]), Math.round(p[1])], in: [0, 0], out: [0, 0] }]);
      drag.current = { kind: "penHandle", start: p, data: null };
    }
  };

  const timeRef = useRef(time);
  timeRef.current = time;

  /** Set scale or rotation, as a keyframe at the playhead when it is animated. */
  const setTransform = (layerId: string, prop: "scale" | "rotation", value: Vec2 | number, coalesceKey: string, label: string) => {
    const l = findLayer(layerId);
    if (!l) return;
    run({ type: "prop.set", layerId, path: `transform.${prop}`, value, ...(isAnimated(l.transform[prop] as never) ? { t: timeRef.current } : {}) }, { coalesceKey, label });
  };

  const onMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const p = toComp(e);
    if (["move", "scale", "rotate", "anchor"].includes(d.kind) && !d.data.moved) {
      // A click with a shaky hand must not nudge or snap anything.
      if (Math.hypot(p[0] - d.start[0], p[1] - d.start[1]) * scale < DRAG_START) return;
      d.data.moved = true;
      if (d.data.stuck) toast(d.data.start.length ? "Layers positioned by a formula stay where they are" : "A formula sets this layer's position. Edit it with = in the Inspector, or turn it into keyframes in Curves.", "error");
    }
    if (d.kind === "move") {
      if (!d.data.start.length) return;
      let dx = p[0] - d.start[0];
      let dy = p[1] - d.start[1];
      const lock = e.shiftKey ? (Math.abs(dx) > Math.abs(dy) ? "y" : "x") : null;
      if (lock === "x") dx = 0;
      if (lock === "y") dy = 0;
      const lines: { x?: number; y?: number } = {};
      if (d.data.box && !e.altKey) {
        const b: Box = { ...d.data.box, x: d.data.box.x + dx, y: d.data.box.y + dy };
        const sx = lock === "x" ? null : snapAxis(stops(b, 0), d.data.targets[0], SNAP / scale);
        const sy = lock === "y" ? null : snapAxis(stops(b, 1), d.data.targets[1], SNAP / scale);
        if (sx) (dx += sx.delta), (lines.x = sx.at);
        if (sy) (dy += sy.delta), (lines.y = sy.at);
      }
      setSnapLines(lines);
      const cmds = d.data.start.map((s: { id: string; pos: Vec2; inv: Mat }) => {
        // convert the comp-space delta into the parent's space
        const a = apply(s.inv, [0, 0]);
        const b = apply(s.inv, [dx, dy]);
        let v: Vec2 = [s.pos[0] + b[0] - a[0], s.pos[1] + b[1] - a[1]];
        v = [Math.round(v[0] * 10) / 10, Math.round(v[1] * 10) / 10];
        const l = findLayer(s.id)!;
        return { type: "prop.set" as const, layerId: s.id, path: "transform.position", value: v, ...(isAnimated(l.transform.position) ? { t: timeRef.current } : {}) };
      });
      run(cmds, { coalesceKey: d.data.key, label: "Move layer" });
    } else if (d.kind === "scale") {
      const o = d.data;
      const handle = boxPoint(o.box, o.f);
      const at = apply(o.matrix, handle);
      const target: Vec2 = [at[0] + p[0] - d.start[0], at[1] + p[1] - d.start[1]];
      const lines: { x?: number; y?: number } = {};
      if (!e.altKey && !e.shiftKey && isUpright(o.matrix)) {
        const sx = o.f[0] === 0.5 ? null : snapAxis([target[0]], o.targets[0], SNAP / scale);
        const sy = o.f[1] === 0.5 ? null : snapAxis([target[1]], o.targets[1], SNAP / scale);
        if (sx) (target[0] = sx.at), (lines.x = sx.at);
        if (sy) (target[1] = sy.at), (lines.y = sy.at);
      }
      setSnapLines(lines);
      const v = scaleTo({ matrix: o.matrix, anchor: o.anchor, scale: o.scale, handle, f: o.f, target, proportional: e.shiftKey });
      setReadout(`Scale ${v[0]}% × ${v[1]}%`);
      setTransform(o.id, "scale", v, o.key, "Scale layer");
    } else if (d.kind === "rotate") {
      const o = d.data;
      // Added up move by move, so going round more than once keeps counting.
      o.turned += turn(o.position, apply(o.parentInv, o.last), apply(o.parentInv, p));
      o.last = p;
      const v = roundAngle(o.rotation + o.turned, e.shiftKey);
      setReadout(`Rotation ${v}°`);
      setTransform(o.id, "rotation", v, o.key, "Rotate layer");
    } else if (d.kind === "anchor") {
      const o = d.data;
      const q = apply(invert(o.matrix), p);
      let v: Vec2 = [Math.round(q[0] * 10) / 10, Math.round(q[1] * 10) / 10];
      if (!e.altKey) {
        const near = [0, 0.5, 1]
          .flatMap((fx) => [0, 0.5, 1].map((fy) => boxPoint(o.box, [fx, fy])))
          .map((c) => ({ c, at: apply(o.matrix, c) }))
          .map(({ c, at }) => ({ c, dist: Math.hypot(at[0] - p[0], at[1] - p[1]) * scale }))
          .sort((x, y) => x.dist - y.dist)[0];
        if (near.dist <= SNAP + 2) v = near.c;
      }
      const by = anchorShift([v[0] - o.anchor[0], v[1] - o.anchor[1]], o.scale, o.rotation);
      const plus = (x: Vec2): Vec2 => [Math.round((x[0] + by[0]) * 1000) / 1000, Math.round((x[1] + by[1]) * 1000) / 1000];
      setReadout(`Anchor ${Math.round(v[0] * 10) / 10}, ${Math.round(v[1] * 10) / 10}`);
      // Position makes up for it, on every keyframe, so the layer and its path stay put.
      const keys = o.pos.keyframes?.length ? (o.pos.keyframes as { id: string; v: Vec2 }[]) : null;
      run(
        [
          { type: "prop.set", layerId: o.id, path: "transform.anchor", value: v },
          ...(keys
            ? keys.map((k) => ({ type: "keyframe.update" as const, layerId: o.id, path: "transform.position", keyframeId: k.id, v: plus(k.v) }))
            : [{ type: "prop.set" as const, layerId: o.id, path: "transform.position", value: plus(o.pos.value) }]),
        ],
        { coalesceKey: o.key, label: "Move anchor point" },
      );
    } else if (d.kind === "create") setRubber([d.start, p]);
    else if (d.kind === "penHandle") {
      const last = pen[pen.length - 1];
      if (!last) return;
      const out: Vec2 = [p[0] - last.p[0], p[1] - last.p[1]];
      setPen([...pen.slice(0, -1), { ...last, out, in: [-out[0], -out[1]] }]);
    }
  };

  const onUp = () => {
    const d = drag.current;
    drag.current = null;
    setSnapLines({});
    setReadout("");
    if (d?.kind === "create" && rubber) {
      const [a, b] = rubber;
      setRubber(null);
      const w = Math.abs(b[0] - a[0]);
      const hgt = Math.abs(b[1] - a[1]);
      if (w < 4 || hgt < 4) return;
      const r = run({
        type: "layer.add",
        layerType: "shape",
        opts: { name: tool === "rect" ? "Rectangle" : "Ellipse", shape: tool as "rect" | "ellipse", size: [Math.round(w), Math.round(hgt)], position: [Math.round((a[0] + b[0]) / 2), Math.round((a[1] + b[1]) / 2)] },
      });
      if (r.ok) setUI({ selection: [(r.results[0] as { layerId: string }).layerId], tool: "select" });
    }
  };

  // ---------- overlay ----------
  const overlay: JSX.Element[] = [];
  for (const id of selection) {
    const l = comp.layers.find((x) => x.id === id);
    if (!l) continue;
    const m = worldMatrix(comp, l, time);
    const bb = rendererRef.current?.layerBBox(id);
    const anchor = apply(m, valueAt(comp, l.transform.anchor, time));
    if (bb) {
      const pts = [
        [bb.x, bb.y],
        [bb.x + bb.width, bb.y],
        [bb.x + bb.width, bb.y + bb.height],
        [bb.x, bb.y + bb.height],
      ].map((q) => apply(m, q as Vec2));
      overlay.push(<polygon key={`bb${id}`} points={pts.map((q) => q.join(",")).join(" ")} className="ov-box" />);
    }
    overlay.push(
      <g key={`an${id}`} className="ov-anchor">
        <circle cx={anchor[0]} cy={anchor[1]} r={6 / scale} />
        <line x1={anchor[0] - 10 / scale} y1={anchor[1]} x2={anchor[0] + 10 / scale} y2={anchor[1]} />
        <line x1={anchor[0]} y1={anchor[1] - 10 / scale} x2={anchor[0]} y2={anchor[1] + 10 / scale} />
      </g>,
    );
    // Scale, rotate and anchor handles, for one selected layer at a time.
    if (bb && selection.length === 1 && !l.locked && !previewBefore && isUsable(m)) {
      const at = (f: Vec2) => apply(m, boxPoint(bb, f));
      if (tool === "select") {
        const len = (a: Vec2, b: Vec2) => Math.hypot(a[0] - b[0], a[1] - b[1]) * scale;
        const w = len(at([0, 0]), at([1, 0]));
        const h = len(at([0, 0]), at([0, 1]));
        const mid = at([0.5, 0.5]);
        const top = at([0.5, 0]);
        // Straight out from the top edge, on the side away from the layer.
        const edge: Vec2 = [m[0], m[1]];
        const n = Math.hypot(edge[0], edge[1]) || 1;
        let out: Vec2 = [edge[1] / n, -edge[0] / n];
        const away = out[0] * (top[0] - mid[0]) + out[1] * (top[1] - mid[1]);
        if (away < 0) out = [-out[0], -out[1]];
        const knob: Vec2 = [top[0] + (out[0] * 24) / scale, top[1] + (out[1] * 24) / scale];
        overlay.push(<line key="rot-line" x1={top[0]} y1={top[1]} x2={knob[0]} y2={knob[1]} className="ov-box" />);
        overlay.push(
          <circle key="rot" cx={knob[0]} cy={knob[1]} r={5 / scale} className="ov-grip ov-rotate" data-handle="rotate" onPointerDown={(e) => startHandle(e, "rotate", id)}>
            <title>Rotate (Shift: 15° steps)</title>
          </circle>,
        );
        for (const { id: hid, f } of SCALE_HANDLES) {
          // Small layers keep only the handles that leave room to grab the layer itself.
          const side = f[0] === 0.5 ? w : f[1] === 0.5 ? h : null;
          if (side !== null ? side < 40 : Math.min(w, h) < 24 && hid !== "se") continue;
          const c = at(f);
          const dir = (Math.atan2(c[1] - mid[1], c[0] - mid[0]) * 180) / Math.PI;
          const cursor = ["ew-resize", "nwse-resize", "ns-resize", "nesw-resize"][((Math.round(dir / 45) % 4) + 4) % 4];
          overlay.push(
            <rect
              key={`sc-${hid}`}
              x={c[0] - 4 / scale}
              y={c[1] - 4 / scale}
              width={8 / scale}
              height={8 / scale}
              className="ov-grip"
              style={{ cursor }}
              data-handle={hid}
              onPointerDown={(e) => startHandle(e, "scale", id, f)}
            >
              <title>Scale (Shift: keep proportions)</title>
            </rect>,
          );
        }
      } else if (tool === "anchor") {
        overlay.push(
          <circle key="anchor-grip" cx={anchor[0]} cy={anchor[1]} r={9 / scale} className="ov-grip ov-anchor-grip" data-handle="anchor" onPointerDown={(e) => startHandle(e, "anchor", id)}>
            <title>Drag the anchor point</title>
          </circle>,
        );
      }
    }
    // Motion path (ED-07): sampled path + keyframe points + spatial tangents.
    const pos = l.transform.position;
    if (pos.keyframes && pos.keyframes.length > 1) {
      const pm = parentMatrix(project, id, time);
      const k = pos.keyframes;
      const samples: string[] = [];
      for (let t = k[0].t; t <= k[k.length - 1].t + 1e-9; t += 1 / comp.fps) {
        const at = apply(pm, rawValueAt(pos, t));
        samples.push(`${at[0]},${at[1]}`);
      }
      overlay.push(<polyline key={`mp${id}`} points={samples.join(" ")} className="ov-path" />);
      k.forEach((kf, i) => {
        const at = apply(pm, kf.v as Vec2);
        overlay.push(<rect key={`mk${kf.id}`} x={at[0] - 4 / scale} y={at[1] - 4 / scale} width={8 / scale} height={8 / scale} className="ov-kf" />);
        const handles: ["spatialIn" | "spatialOut", boolean][] = [
          ["spatialIn", i > 0],
          ["spatialOut", i < k.length - 1],
        ];
        for (const [side, show] of handles) {
          if (!show) continue;
          const off = kf[side] ?? [0, 0];
          const hp = apply(pm, [(kf.v as Vec2)[0] + off[0], (kf.v as Vec2)[1] + off[1]]);
          overlay.push(<line key={`ml${kf.id}${side}`} x1={at[0]} y1={at[1]} x2={hp[0]} y2={hp[1]} className="ov-tan" />);
          overlay.push(
            <circle
              key={`mh${kf.id}${side}`}
              cx={hp[0]}
              cy={hp[1]}
              r={5 / scale}
              className="ov-handle"
              onPointerDown={(e) => {
                e.stopPropagation();
                (e.target as Element).setPointerCapture(e.pointerId);
                const inv = invert(pm);
                const key = `tan-${Date.now()}`;
                const move = (ev: PointerEvent) => {
                  const q = apply(inv, toComp(ev));
                  const v: Vec2 = [Math.round(q[0] - (kf.v as Vec2)[0]), Math.round(q[1] - (kf.v as Vec2)[1])];
                  const opp: Vec2 = [-v[0], -v[1]];
                  run(
                    {
                      type: "keyframe.update",
                      layerId: id,
                      path: "transform.position",
                      keyframeId: kf.id,
                      [side]: v,
                      ...(ev.altKey ? {} : { [side === "spatialIn" ? "spatialOut" : "spatialIn"]: opp }),
                    } as never,
                    { coalesceKey: key, label: "Edit motion path" },
                  );
                };
                const up = () => {
                  window.removeEventListener("pointermove", move);
                  window.removeEventListener("pointerup", up);
                };
                window.addEventListener("pointermove", move);
                window.addEventListener("pointerup", up);
              }}
            />,
          );
        }
      });
    }
  }
  if (rubber) {
    const [a, b] = rubber;
    overlay.push(<rect key="rubber" x={Math.min(a[0], b[0])} y={Math.min(a[1], b[1])} width={Math.abs(b[0] - a[0])} height={Math.abs(b[1] - a[1])} className="ov-rubber" />);
  }
  if (pen.length) {
    const d = pen.map((pt, i) => (i === 0 ? `M${pt.p[0]} ${pt.p[1]}` : `C${pen[i - 1].p[0] + pen[i - 1].out[0]} ${pen[i - 1].p[1] + pen[i - 1].out[1]} ${pt.p[0] + pt.in[0]} ${pt.p[1] + pt.in[1]} ${pt.p[0]} ${pt.p[1]}`)).join("");
    overlay.push(<path key="pen" d={d} className="ov-pen" />);
    pen.forEach((pt, i) => overlay.push(<rect key={`pp${i}`} x={pt.p[0] - 4 / scale} y={pt.p[1] - 4 / scale} width={8 / scale} height={8 / scale} className="ov-kf" />));
  }
  if (snapLines.x !== undefined) overlay.push(<line key="snap-x" x1={snapLines.x} y1={-oy / scale} x2={snapLines.x} y2={comp.height + oy / scale} className="ov-snap" />);
  if (snapLines.y !== undefined) overlay.push(<line key="snap-y" x1={-ox / scale} y1={snapLines.y} x2={comp.width + ox / scale} y2={snapLines.y} className="ov-snap" />);
  // Title/action safe guides (80% / 90%).
  const guides = [0.9, 0.8].map((f) => (
    <rect key={`safe${f}`} x={(comp.width * (1 - f)) / 2} y={(comp.height * (1 - f)) / 2} width={comp.width * f} height={comp.height * f} className="ov-safe" />
  ));

  return (
    <div
      ref={wrapRef}
      className={`viewer tool-${tool}`}
      onPointerDown={onDown}
      onPointerMove={onMove}
      onPointerUp={onUp}
      onPointerCancel={onUp}
      onDoubleClick={() => tool === "pen" && finishPen(false)}
      data-testid="viewer"
    >
      <div className="stage-frame" style={{ left: ox, top: oy, width: comp.width * scale, height: comp.height * scale }}>
        <div
          ref={stageRef}
          className="stage"
          // Coarser: laid out smaller and scaled up. will-change keeps Chrome from painting it finer again.
          style={level < 1 ? { width: comp.width * scale * level, height: comp.height * scale * level, transform: `scale(${1 / level})`, willChange: "transform" } : { width: comp.width, height: comp.height, transform: `scale(${scale})` }}
        />
      </div>
      <svg className="overlay" width={size.w} height={size.h}>
        <g transform={`translate(${ox} ${oy}) scale(${scale})`} style={{ vectorEffect: "non-scaling-stroke" } as React.CSSProperties}>
          {guides}
          {overlay}
        </g>
      </svg>
      {previewBefore && <div className="viewer-badge">Showing BEFORE Claude's change set</div>}
      <div className="viewer-info">
        {comp.width}×{comp.height} · {comp.fps} fps · {Math.round(scale * 100)}%{level < 1 && ` · playing at ${level === 0.5 ? "half" : "quarter"} resolution`}{tool === "pen" && " · Pen: click to add points, drag for curves, click the first point to close, Enter to finish"}
        {tool === "anchor" && " · Anchor: select a layer, then drag its anchor point"}
        {readout && ` · ${readout}`}
      </div>
    </div>
  );
}
