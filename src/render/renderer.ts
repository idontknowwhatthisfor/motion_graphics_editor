/**
 * The one renderer: draws a ResolvedScene as SVG. The editor preview, the
 * `render_frame` checks and the compiled HyperFrames export all run this same
 * code in Chromium, so preview pixels match export pixels.
 */
import type { CharState, ResolvedLayer, ResolvedMask, ResolvedPaint, ResolvedPerspective, ResolvedScene } from "../core/evaluate";
import { seedOf } from "../core/expressions";
import { apply, IDENTITY, invert, multiply, type Mat } from "../core/geometry";
import { around, cornersOf, drawnBox, sceneBox, spreadOf, type Box } from "./bounds";
import { fontString, withFallback, type MeasureText } from "./font";
import { domChanges, h, patchChildren, SVG_NS, type Attrs, type VNode } from "./vdom";

const BIG = 100000;
const BIG_RECT = `M${-BIG} ${-BIG}H${BIG}V${BIG}H${-BIG}Z`;

const num = (n: number) => (Math.abs(n) < 1e-9 ? 0 : Math.round(n * 10000) / 10000);
const matrix = (m: Mat) => `matrix(${m.map(num).join(" ")})`;
const safe = (id: string) => id.replace(/[^a-zA-Z0-9_-]/g, "_");

let sharedCtx: CanvasRenderingContext2D | null = null;
function metrics(text: string, font: string, align: CanvasTextAlign = "left", tracking = 0): TextMetrics | null {
  if (!sharedCtx) sharedCtx = document.createElement("canvas").getContext("2d");
  if (!sharedCtx) return null;
  sharedCtx.font = font;
  sharedCtx.textAlign = align;
  sharedCtx.letterSpacing = `${tracking}px`;
  return sharedCtx.measureText(text);
}
export const canvasMeasure: MeasureText = Object.assign((text: string, font: string) => metrics(text, font)?.width ?? text.length * 10, {
  ink(text: string, font: string, align: CanvasTextAlign, tracking: number): Box | null {
    const m = metrics(text, font, align, tracking);
    return m && [-m.actualBoundingBoxLeft, -m.actualBoundingBoxAscent, m.actualBoundingBoxRight, m.actualBoundingBoxDescent];
  },
});

interface Ctx {
  defs: VNode[];
  measure: MeasureText;
  scene: ResolvedScene;
  /** Set for exports; see flatSheet. */
  view?: View;
  /** Set for previews: size on the page of one pixel of the comp being drawn (CSS px). */
  shown?: number;
}

export interface RenderOptions {
  /** For an export, drawn on a canvas: exported pixels per comp pixel (see flatSheet). */
  density?: number;
  /** For a preview: how large it is shown, in CSS pixels per comp pixel (see liveSheet). */
  shown?: number;
  /** Lay the picture out at this many CSS pixels per comp pixel instead of one. */
  size?: number;
}

/** What the exported frame shows of the comp being drawn. */
interface View {
  /** Size of the frame, and from the comp's pixels to the frame's. */
  width: number;
  height: number;
  toFrame: Mat;
  /** How far outside the frame something still shows, because a blur or shadow brings it in (px). */
  reach: number;
  /** Exported pixels per pixel of the frame. */
  density: number;
}
const scaleOf = (m: Mat) => Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));
const shownIn = (ctx: Ctx, L: ResolvedLayer) => ctx.shown && ctx.shown * scaleOf(L.matrix);
/** The view from inside a layer. */
function inside(view: View | undefined, L: ResolvedLayer): View | undefined {
  return view && { ...view, toFrame: multiply(view.toFrame, L.matrix), reach: view.reach + spreadOf(L.effects) * scaleOf(view.toFrame) };
}

/**
 * Add a mask, filter, gradient or clip to <defs>; returns the url(#id) to use it.
 *
 * The id carries a fingerprint of the content. Chrome repaints what a mask
 * covers when that mask changes, but not when a mask INSIDE it changes, so an
 * animated crop kept showing its first value. With the fingerprint, a change
 * deep inside gives new ids all the way up, because whatever refers to it
 * changes too. The key stays the same, so the elements are reused.
 */
function define(ctx: Ctx, tag: string, key: string, attrs: Attrs, kids: VNode[]): string {
  const id = `${key}_${(seedOf(JSON.stringify([attrs, kids])) >>> 0).toString(36)}`;
  ctx.defs.push(h(tag, key, { id, ...attrs }, kids));
  return `url(#${id})`;
}

function paintRef(ctx: Ctx, paint: ResolvedPaint, key: string): string {
  if (paint.kind === "solid") return paint.color;
  const stops = paint.stops.map((s, i) => h("stop", String(i), { offset: num(s.offset), "stop-color": s.color }));
  if (paint.kind === "linear")
    return define(ctx, "linearGradient", `g_${key}`, { gradientUnits: "userSpaceOnUse", x1: num(paint.start[0]), y1: num(paint.start[1]), x2: num(paint.end[0]), y2: num(paint.end[1]) }, stops);
  const r = Math.hypot(paint.end[0] - paint.start[0], paint.end[1] - paint.start[1]);
  return define(ctx, "radialGradient", `g_${key}`, { gradientUnits: "userSpaceOnUse", cx: num(paint.start[0]), cy: num(paint.start[1]), r: num(r) }, stops);
}

function blurFilter(ctx: Ctx, amount: number): string {
  const key = `blur_${Math.round(amount * 10)}`;
  const known = ctx.defs.find((d) => d.key === key);
  if (known) return `url(#${known.attrs.id})`;
  return define(ctx, "filter", key, { x: "-50%", y: "-50%", width: "200%", height: "200%" }, [h("feGaussianBlur", "b", { stdDeviation: num(amount / 2) })]);
}

function textContent(ctx: Ctx, L: ResolvedLayer): VNode[] {
  const c = L.content;
  if (c.type !== "text") return [];
  const lines = c.text.split("\n");
  const lh = c.size * c.lineHeight;
  const anchor = c.align === "left" ? "start" : c.align === "right" ? "end" : "middle";
  const common = {
    "font-family": withFallback(c.family),
    "font-size": num(c.size),
    "font-weight": c.weight,
    "font-style": c.italic ? "italic" : "normal",
    fill: c.fill,
    stroke: c.stroke && c.stroke.width > 0 ? c.stroke.color : undefined,
    "stroke-width": c.stroke && c.stroke.width > 0 ? num(c.stroke.width) : undefined,
    "paint-order": "stroke",
    "xml:space": "preserve",
    style: "white-space:pre",
  };
  if (!c.chars) {
    return [
      h(
        "text",
        "t",
        { ...common, "text-anchor": anchor, "letter-spacing": c.tracking ? num(c.tracking) : undefined },
        lines.map((ln, i) => h("tspan", String(i), { x: 0, y: num(i * lh) }, ln || " ")),
      ),
    ];
  }
  // Per-character layout for text animators (ED-10).
  const font = fontString(c);
  const out: VNode[] = [];
  let ci = 0;
  lines.forEach((line, li) => {
    const lc = Array.from(line);
    const adv: number[] = [];
    let prefix = "";
    let prevW = 0;
    for (const ch of lc) {
      prefix += ch;
      const w = ctx.measure(prefix, font);
      adv.push(w - prevW + c.tracking);
      prevW = w;
    }
    const total = adv.reduce((a, b) => a + b, 0) - (lc.length ? c.tracking : 0);
    let x = c.align === "left" ? 0 : c.align === "right" ? -total : -total / 2;
    lc.forEach((ch, k) => {
      const st: CharState = c.chars![ci + k];
      const w = adv[k] - c.tracking;
      if (!/\s/.test(ch) && st && st.opacity > 0.0005) {
        const cx = x + w / 2;
        const cy = li * lh - c.size * 0.35;
        const tr =
          `translate(${num(cx + st.dx)} ${num(cy + st.dy)})` +
          (st.rot ? ` rotate(${num(st.rot)})` : "") +
          (st.sx !== 1 || st.sy !== 1 ? ` scale(${num(st.sx)} ${num(st.sy)})` : "") +
          ` translate(${num(-w / 2)} ${num(c.size * 0.35)})`;
        out.push(
          h(
            "text",
            `c${ci + k}`,
            {
              ...common,
              fill: st.fill,
              transform: tr,
              opacity: st.opacity < 0.9995 ? num(st.opacity) : undefined,
              filter: st.blur > 0.05 ? blurFilter(ctx, st.blur) : undefined,
            },
            ch,
          ),
        );
      }
      x += adv[k];
    });
    ci += lc.length + 1; // +1 for the newline
  });
  return out;
}

function shapeContent(ctx: Ctx, L: ResolvedLayer): VNode[] {
  const c = L.content;
  if (c.type !== "shape" || c.paths.length === 0) return [];
  const key = safe(L.id);
  const out: VNode[] = [];
  const allD = c.paths.join("");
  let fillD = allD;
  let fillRule: string = "nonzero";
  let fillMask: string | undefined;
  if (c.combine === "exclude") fillRule = "evenodd";
  if ((c.combine === "subtract" || c.combine === "intersect") && c.paths.length > 1) {
    fillD = c.paths[0];
    const mid = `bool_${key}`;
    const rest = c.paths.slice(1);
    const kids = [h("path", "bg", { d: BIG_RECT, fill: "#fff" }), ...rest.map((d, i) => h("path", String(i), { d, fill: "#000" }))];
    if (c.combine === "intersect") {
      // Build an intersection by successive masks.
      rest.forEach((d, i) => {
        const path = h("path", "p", { d, fill: "#fff" });
        fillMask = define(ctx, "mask", `${mid}_${i}`, { maskUnits: "userSpaceOnUse", x: -BIG, y: -BIG, width: 2 * BIG, height: 2 * BIG }, [
          fillMask ? h("g", "g", { mask: fillMask }, [path]) : path,
        ]);
      });
    } else fillMask = define(ctx, "mask", mid, { maskUnits: "userSpaceOnUse", x: -BIG, y: -BIG, width: 2 * BIG, height: 2 * BIG }, kids);
  }
  if (c.fill && c.fill.opacity > 0) {
    out.push(
      h("path", "fill", {
        d: fillD,
        fill: paintRef(ctx, c.fill.paint, `${key}_f`),
        "fill-rule": fillRule,
        "fill-opacity": c.fill.opacity < 1 ? num(c.fill.opacity) : undefined,
        mask: fillMask,
      }),
    );
  }
  if (c.stroke && c.stroke.width > 0 && c.stroke.opacity > 0) {
    const tr = c.stroke.trim;
    out.push(
      h("path", "stroke", {
        d: allD,
        fill: "none",
        stroke: paintRef(ctx, c.stroke.paint, `${key}_s`),
        "stroke-width": num(c.stroke.width),
        "stroke-opacity": c.stroke.opacity < 1 ? num(c.stroke.opacity) : undefined,
        "stroke-linecap": c.stroke.lineCap,
        "stroke-linejoin": c.stroke.lineJoin,
        pathLength: tr ? 100 : undefined,
        "stroke-dasharray": tr ? tr.dasharray : undefined,
        "stroke-dashoffset": tr ? tr.dashoffset : undefined,
      }),
    );
  }
  // Repeater (ED-09): the same drawing once per copy, each with its own transform.
  if (c.repeats)
    return c.repeats.map((r, i) =>
      h("g", `rep${i}`, { transform: matrix(r.matrix), opacity: r.opacity < 1 ? num(r.opacity) : undefined }, out),
    );
  return out;
}

/** Blur radius in px per unit of (depth difference / distance), times the f-number. */
const LENS = 300;
/**
 * The round aperture: eight taps on a ring, filled in by a small blur. The blur
 * comes last, once for all of them: blurring every tap gives the same picture,
 * but Chrome then really blurs eight times (most of a frame's time, measured).
 */
const APERTURE = Array.from({ length: 8 }, (_, i) => [0.62 * Math.cos((i * Math.PI) / 4), 0.62 * Math.sin((i * Math.PI) / 4)] as const);

/** Radius of the strongest lens blur on a sheet of height H (px); 0 = everything is sharp. */
function lensRadius(H: number, pv: ResolvedPerspective): number {
  if (!pv.dof) return 0;
  const line = pv.origin[1] + pv.dof.focus;
  const reach = Math.max(Math.abs(line), Math.abs(H - line)) - pv.dof.sharpZone;
  const r = Math.min(80, ((LENS / pv.dof.fStop) * Math.abs(Math.tan((pv.tiltX * Math.PI) / 180)) * reach) / pv.distance);
  return reach > 1 && r > 0.4 ? r : 0;
}

/** How finely something shown at this scale is drawn: in whole times when it is enlarged, else in steps of an eighth. */
const fineness = (scale: number) => (scale > 1 ? Math.round(scale) : scale > 0.125 ? Math.ceil(scale * 8) / 8 : scale);
/** Largest canvas for a sheet, in pixels: 20 times a full HD frame. */
const SHEET_LIMIT = 40e6;

/** The part of a tilted sheet that the exported frame shows, in the sheet's pixels, and how many canvas pixels each of them gets. */
interface SheetPart {
  x: number;
  y: number;
  width: number;
  height: number;
  density: number;
}
/** Null when none of it shows. */
function sheetPart(ctx: Ctx, view: View, scene: ResolvedScene, pv: ResolvedPerspective): SheetPart | null {
  const scale = scaleOf(view.toFrame);
  const content = sceneBox(scene, ctx.measure);
  if (!content || scale * Math.max(scene.width, scene.height) < 0.5) return null; // empty, or smaller than a pixel
  const seen = seenBy(view, view.reach + 2 * lensRadius(scene.height, pv) * scale + 8, pv);
  // Rounded to 64 px, so the canvas keeps its size while the camera moves.
  const [x, y] = [0, 1].map((i) => Math.floor(Math.max(content[i], seen?.[i] ?? -Infinity) / 64) * 64);
  const [width, height] = [0, 1].map((i) => Math.ceil(Math.min(content[i + 2], seen?.[i + 2] ?? Infinity) / 64) * 64 - [x, y][i]);
  if (width <= 0 || height <= 0) return null;
  const wanted = view.density * fineness(scale);
  const density = Math.min(wanted, Math.sqrt(SHEET_LIMIT / (width * height)));
  // Seen up to the horizon, a wide sheet would come out blurred. The exporter takes screenshots instead.
  if (density < wanted / 2) throw new Error("a nested comp is tilted too steeply");
  return { x, y, width, height, density };
}

/** What a frame, and `pad` pixels around it, shows of the plane a tilted sheet lies in; null when that goes past the horizon. */
function seenBy(view: View, pad: number, pv: ResolvedPerspective): Box | null {
  const [a, b] = [(pv.tiltX * Math.PI) / 180, (pv.tiltY * Math.PI) / 180];
  const [sa, ca, sb, cb] = [Math.sin(a), Math.cos(a), Math.sin(b), Math.cos(b)];
  const d = pv.distance;
  const back = invert(view.toFrame);
  // `tilted` (bounds.ts) the other way: u = cb x / w and v = (sa sb x + ca y) / w, with w = 1 + (sb ca x - sa y) / d.
  const points = cornersOf([-pad, -pad, view.width + pad, view.height + pad]).map((c) => {
    const p = apply(back, c);
    const [u, v] = [p[0] - pv.origin[0], p[1] - pv.origin[1]];
    const m = [cb - (u * sb * ca) / d, (u * sa) / d, sa * sb - (v * sb * ca) / d, ca + (v * sa) / d];
    const det = m[0] * m[3] - m[1] * m[2];
    const x = (u * m[3] - v * m[1]) / det;
    const y = (v * m[0] - u * m[2]) / det;
    return 1 + (sb * ca * x - sa * y) / d > 0.05 ? [x + pv.origin[0], y + pv.origin[1]] : null;
  });
  return points.every((p) => p) ? around(points as number[][]) : null;
}

/**
 * A tilted sheet for an export: its content drawn flat on a canvas of its own,
 * which Chrome then tilts as a finished picture. That is what Chrome does on a
 * normal page. Drawing the page on a canvas, as exports do, it draws right
 * through the tilt instead, and curved strokes come out too thick (Chrome 159).
 */
function flatSheet(part: SheetPart, W: number, H: number, pv: ResolvedPerspective, body: VNode[]): VNode {
  const { x, y, width, height, density } = part;
  const tilt = `perspective(${num(pv.distance)}px) rotateX(${num(pv.tiltX)}deg) rotateY(${num(pv.tiltY)}deg)`;
  return h("div", "d", { style: `width:${W}px;height:${H}px;transform-origin:${pv.origin.map((n) => `${num(n)}px`).join(" ")};transform:${tilt}` }, [
    h("canvas", "flat", { width: Math.ceil(width * density), height: Math.ceil(height * density), content: "drawable", layoutsubtree: "", style: `position:absolute;left:${x}px;top:${y}px;width:${width}px;height:${height}px` }, [
      h("div", "in", { drawable: "", style: `width:${width}px;height:${height}px` }, [h("svg", "s", { width, height, viewBox: `${x} ${y} ${width} ${height}`, style: "display:block;overflow:hidden" }, body)]),
    ]),
  ]);
}

/**
 * A tilted sheet on the page. Chrome paints one at the screen's full density
 * for the size it is laid out at, however small it is shown: on a Retina screen
 * four times the pixels needed, and playback dropped from 30 to 10 fps. So it is
 * laid out about as large as it is shown and scaled back up inside the tilt.
 */
function liveSheet(W: number, H: number, pv: ResolvedPerspective, shown: number | undefined, body: VNode[]): VNode {
  const tilt = `perspective(${num(pv.distance)}px) rotateX(${num(pv.tiltX)}deg) rotateY(${num(pv.tiltY)}deg)`;
  const [ox, oy] = pv.origin.map(num);
  const f = shown ? Math.min(1, Math.max(0.125, fineness(shown))) : 1;
  if (f === 1)
    return h("div", "d", { style: `width:${W}px;height:${H}px;transform-origin:${ox}px ${oy}px;transform:${tilt}` }, [
      h("svg", "s", { width: W, height: H, style: "display:block;overflow:visible" }, body),
    ]);
  const [w, h2] = [num(W * f), num(H * f)];
  return h("div", "d", { style: `width:${w}px;height:${h2}px;transform-origin:0 0;transform:translate(${ox}px,${oy}px) ${tilt} translate(${-ox}px,${-oy}px) scale(${num(1 / f)})` }, [
    h("svg", "s", { width: w, height: h2, viewBox: `0 0 ${W} ${H}`, style: "display:block;overflow:visible" }, body),
  ]);
}

/**
 * Depth of field of a tilted sheet. For a plane turned around a horizontal
 * axis the lens blur grows linearly with the screen distance from the focus
 * line, so it is built from a few blur levels cross-faded by soft horizontal
 * bands, all in one filter (the sheet itself is drawn once).
 */
function lensBlur(ctx: Ctx, key: string, m: Mat, H: number, pv: ResolvedPerspective): string | undefined {
  const maxR = lensRadius(H, pv);
  if (!pv.dof || !maxR) return undefined;
  const { focus, sharpZone } = pv.dof;
  const line = pv.origin[1] + focus;
  const reach = Math.max(Math.abs(line), Math.abs(H - line)) - sharpZone;
  const det = m[0] * m[3] - m[1] * m[2];
  if (Math.abs(det) < 1e-9) return undefined;
  // Only what the composition's frame shows, seen from layer space, plus room
  // for the blur to pull in pixels from outside it: a larger area is much slower.
  const { width: FW, height: FH } = ctx.scene;
  const corners = [[0, 0], [FW, 0], [0, FH], [FW, FH]].map(([x, y]) => {
    const [dx, dy] = [x - m[4], y - m[5]];
    return [(m[3] * dx - m[2] * dy) / det, (m[0] * dy - m[1] * dx) / det];
  });
  const pad = 2 * maxR + 4;
  const x0 = Math.min(...corners.map((c) => c[0])) - pad;
  const y0 = Math.min(...corners.map((c) => c[1])) - pad;
  const x1 = Math.max(...corners.map((c) => c[0])) + pad;
  const y1 = Math.max(...corners.map((c) => c[1])) + pad;
  const box = { x: num(x0), width: num(x1 - x0) };
  const prims: VNode[] = [];
  let n = 0;
  const add = (tag: string, attrs: Record<string, string | number>, kids?: VNode[]) => {
    const result = `d${n++}`;
    prims.push(h(tag, result, { ...attrs, result }, kids));
    return result;
  };
  const disc = (r: number): string => {
    // Under a few px, or in the weaker levels, the shape of the aperture does not show.
    if (r < 5 || r < maxR / 2) return add("feGaussianBlur", { in: "SourceGraphic", stdDeviation: num(r / 2) });
    let taps = APERTURE.map(([x, y]) => add("feOffset", { in: "SourceGraphic", dx: num(x * r), dy: num(y * r) }));
    // Averaged in pairs, so 8-bit rounding does not add up to banding.
    while (taps.length > 1)
      taps = taps.filter((_, i) => i % 2 === 0).map((p, i) => add("feComposite", { in: p, in2: taps[2 * i + 1], operator: "arithmetic", k1: 0, k2: 0.5, k3: 0.5, k4: 0 }));
    return add("feGaussianBlur", { in: taps[0], stdDeviation: num(r * 0.24) });
  };
  let cur = "SourceGraphic";
  let from = 0;
  for (const to of [0.12, 0.3, 0.6, 1]) {
    const mid = sharpZone + ((from + to) / 2) * reach;
    const far = add("feFlood", { "flood-color": "#fff", ...box, y: num(Math.min(y0, line - mid - 1)), height: num(Math.max(1, line - mid - y0)) });
    const near = add("feFlood", { "flood-color": "#fff", ...box, y: num(line + mid), height: num(Math.max(1, y1 - line - mid)) });
    const both = add("feMerge", {}, [h("feMergeNode", "a", { in: far }), h("feMergeNode", "b", { in: near })]);
    const band = add("feGaussianBlur", { in: both, stdDeviation: `0 ${num(((to - from) * reach) / 3.4)}` });
    const keep = add("feComposite", { in: cur, in2: band, operator: "out" });
    const soft = add("feComposite", { in: disc(to * maxR), in2: band, operator: "in" });
    cur = add("feComposite", { in: keep, in2: soft, operator: "arithmetic", k1: 0, k2: 1, k3: 1, k4: 0 });
    from = to;
  }
  // sRGB on purpose: linear light would bloom more, but at 8 bits it tints the darks.
  return define(ctx, "filter", `lens_${key}`, { filterUnits: "userSpaceOnUse", ...box, y: num(y0), height: num(y1 - y0), "color-interpolation-filters": "sRGB" }, prims);
}

function layerContent(ctx: Ctx, L: ResolvedLayer): VNode[] {
  const c = L.content;
  switch (c.type) {
    case "solid":
      return [h("rect", "r", { x: 0, y: 0, width: c.width, height: c.height, fill: c.color })];
    case "image":
      return c.src ? [h("image", "i", { href: c.src, x: 0, y: 0, width: c.width, height: c.height, preserveAspectRatio: "none" })] : [];
    case "reference":
      return c.src
        ? [
            h("foreignObject", "fo", { x: 0, y: 0, width: c.width, height: c.height }, [
              h("video", "v", { src: c.src, muted: "", playsinline: "", preload: "auto", "data-time": num(c.mediaTime), style: `width:${c.width}px;height:${c.height}px;display:block` }),
            ]),
          ]
        : [];
    case "video":
      if (c.frameSrc) return [h("image", "f", { href: c.frameSrc, x: 0, y: 0, width: c.width, height: c.height, preserveAspectRatio: "none" })];
      return c.src
        ? [
            h("foreignObject", "fo", { x: 0, y: 0, width: c.width, height: c.height }, [
              h("video", "v", { src: c.src, muted: "", playsinline: "", preload: "auto", "data-time": num(c.mediaTime), style: `width:${c.width}px;height:${c.height}px;display:block` }),
            ]),
          ]
        : [];
    case "audio":
      return [];
    case "shape":
      return shapeContent(ctx, L);
    case "text":
      return textContent(ctx, L);
    case "null":
      return [];
    case "precomp": {
      if (!c.scene) return [];
      if (c.perspective) {
        // SVG transforms are flat, so a tilted comp goes through an HTML box with a CSS 3D transform.
        const pv = c.perspective;
        const at = { x: 0, y: 0, width: c.width, height: c.height, style: "overflow:visible" };
        const lens = lensBlur(ctx, safe(L.id), L.matrix, c.height, pv);
        const nested: Ctx = { ...ctx, scene: c.scene, shown: shownIn(ctx, L) };
        const view = inside(ctx.view, L);
        const part = view && sheetPart(ctx, view, c.scene, pv);
        if (part === null) return [];
        // What is nested in the sheet is seen through the part of it that is drawn.
        if (part) nested.view = { width: part.width, height: part.height, toFrame: [1, 0, 0, 1, -part.x, -part.y], reach: 0, density: part.density };
        const body = sceneBody(nested, c.scene, true);
        const sheet = part ? flatSheet(part, c.width, c.height, pv, body) : liveSheet(c.width, c.height, pv, nested.shown, body);
        return [h("g", "lens", { filter: lens }, [h("foreignObject", "tilt", at, [sheet])])];
      }
      const clip = define(ctx, "clipPath", `clip_${safe(L.id)}`, {}, [h("rect", "r", { x: 0, y: 0, width: c.width, height: c.height })]);
      const inner: Ctx = { ...ctx, scene: c.scene, view: inside(ctx.view, L), shown: shownIn(ctx, L) };
      return [h("g", "nest", { "clip-path": clip }, sceneBody(inner, c.scene, true))];
    }
  }
}

/** Effects (ED-11) as one SVG filter chain; returns a filter url or undefined. */
function effectFilter(ctx: Ctx, L: ResolvedLayer): string | undefined {
  const fx = L.effects.filter((e) => e.kind !== "gradientOverlay");
  if (!fx.length) return undefined;
  const prims: VNode[] = [];
  let cur = "SourceGraphic";
  let n = 0;
  const r = () => `r${n++}`;
  for (const e of fx) {
    if (e.kind === "blur") {
      if (e.amount <= 0) continue;
      const o = r();
      prims.push(h("feGaussianBlur", o, { in: cur, stdDeviation: num(e.amount / 2), result: o }));
      cur = o;
    } else if (e.kind === "colorCorrect") {
      const slope = Math.max(0, 1 + e.contrast / 100);
      const intercept = (1 - slope) / 2 + e.brightness / 200;
      const o = r();
      const f = (ch: string) => h(`feFunc${ch}`, ch, { type: "linear", slope: num(slope), intercept: num(intercept) });
      prims.push(h("feComponentTransfer", o, { in: cur, result: o }, [f("R"), f("G"), f("B")]));
      cur = o;
      if (e.saturation) {
        const o2 = r();
        prims.push(h("feColorMatrix", o2, { in: cur, type: "saturate", values: num(Math.max(0, 1 + e.saturation / 100)), result: o2 }));
        cur = o2;
      }
      if (e.hue) {
        const o3 = r();
        prims.push(h("feColorMatrix", o3, { in: cur, type: "hueRotate", values: num(e.hue), result: o3 }));
        cur = o3;
      }
    } else if (e.kind === "dropShadow" || e.kind === "glow") {
      const color = e.color;
      const fl = r();
      const sh = r();
      const bl = r();
      prims.push(h("feFlood", fl, { "flood-color": color, "flood-opacity": e.kind === "dropShadow" ? num(e.opacity) : 1, result: fl }));
      prims.push(h("feComposite", sh, { in: fl, in2: cur, operator: "in", result: sh }));
      const soft = e.kind === "dropShadow" ? e.softness : e.radius;
      prims.push(h("feGaussianBlur", bl, { in: sh, stdDeviation: num(soft / 2), result: bl }));
      let under = bl;
      if (e.kind === "dropShadow") {
        const of = r();
        prims.push(h("feOffset", of, { in: bl, dx: num(e.dx), dy: num(e.dy), result: of }));
        under = of;
      } else {
        const gi = r();
        prims.push(h("feComponentTransfer", gi, { in: bl, result: gi }, [h("feFuncA", "A", { type: "linear", slope: num(e.intensity) })]));
        under = gi;
      }
      const m = r();
      prims.push(h("feMerge", m, { result: m }, [h("feMergeNode", "a", { in: under }), h("feMergeNode", "b", { in: cur })]));
      cur = m;
    }
  }
  if (!prims.length) return undefined;
  return define(ctx, "filter", `fx_${safe(L.id)}`, { filterUnits: "userSpaceOnUse", ...effectArea(ctx, L), "color-interpolation-filters": "sRGB" }, prims);
}

/**
 * The area a layer's effects work on: around what they draw, and at most the
 * comp's own size past its frame. Chrome goes through all of it for each step
 * of each effect. It used to be three times the comp for every layer, however
 * small, and the shadows on a pinboard took most of a frame's time.
 */
function effectArea(ctx: Ctx, L: ResolvedLayer): { x: number; y: number; width: number; height: number } {
  const { width: W, height: H } = ctx.scene;
  const [left, top, right, bottom] = drawnBox(L, ctx.measure) ?? [0, 0, 0, 0];
  const within = (v: number, size: number) => Math.max(-size, Math.min(2 * size, v));
  const [x, y] = [Math.floor(within(left - 8, W)), Math.floor(within(top - 8, H))];
  return { x, y, width: Math.ceil(within(right + 8, W)) - x, height: Math.ceil(within(bottom + 8, H)) - y };
}

/** Gradient overlay effects: a gradient clipped to the layer's own alpha. */
function gradientOverlays(ctx: Ctx, L: ResolvedLayer, content: VNode[]): VNode[] {
  const out: VNode[] = [];
  L.effects.forEach((e, i) => {
    if (e.kind !== "gradientOverlay" || e.opacity <= 0) return;
    const key = `${safe(L.id)}_go${i}`;
    const fill = paintRef(ctx, { kind: e.gradient, stops: e.stops, start: e.start, end: e.end }, key);
    const mask = define(ctx, "mask", `gm_${key}`, { maskUnits: "userSpaceOnUse", x: -BIG, y: -BIG, width: 2 * BIG, height: 2 * BIG, style: "mask-type:alpha" }, content);
    out.push(h("g", `go${i}`, { mask }, [h("path", "p", { d: BIG_RECT, fill, opacity: e.opacity < 1 ? num(e.opacity) : undefined })]));
  });
  return out;
}

/** Layer masks (ED-04): composed in layer space. Returns a mask url or undefined. */
function layerMask(ctx: Ctx, L: ResolvedLayer): string | undefined {
  if (L.masks.length === 0) return undefined;
  const id = `lm_${safe(L.id)}`;
  const shape = (m: ResolvedMask, color: string, k: string): VNode =>
    h("path", k, {
      d: m.inverted ? BIG_RECT + m.d : m.d,
      "fill-rule": m.inverted ? "evenodd" : "nonzero",
      fill: color,
      "fill-opacity": m.opacity < 1 ? num(m.opacity) : undefined,
      filter: m.feather > 0.05 ? blurFilter(ctx, m.feather) : undefined,
    });
  let kids: VNode[] = [];
  if (L.masks[0].mode !== "add") kids.push(h("path", "base", { d: BIG_RECT, fill: "#fff" }));
  L.masks.forEach((m, i) => {
    if (m.mode === "add") kids.push(shape(m, "#fff", `m${i}`));
    else if (m.mode === "subtract") kids.push(shape(m, "#000", `m${i}`));
    else {
      const mask = define(ctx, "mask", `${id}_i${i}`, { maskUnits: "userSpaceOnUse", x: -BIG, y: -BIG, width: 2 * BIG, height: 2 * BIG }, [shape(m, "#fff", "p")]);
      kids = [h("g", `ig${i}`, { mask }, kids)];
    }
  });
  return define(ctx, "mask", id, { maskUnits: "userSpaceOnUse", x: -BIG, y: -BIG, width: 2 * BIG, height: 2 * BIG }, kids);
}

function layerNode(ctx: Ctx, L: ResolvedLayer, keyPrefix = "", selectable = true): VNode {
  const content = layerContent(ctx, L);
  const inner = h("g", "content", { transform: matrix(L.matrix), mask: layerMask(ctx, L), "data-content": selectable ? L.id : undefined }, [...content, ...gradientOverlays(ctx, L, content)]);
  const filter = effectFilter(ctx, L);
  return h(
    "g",
    keyPrefix + L.id,
    {
      "data-layer": keyPrefix || !selectable ? undefined : L.id,
      opacity: L.opacity < 1 ? num(L.opacity) : undefined,
      style: L.blendMode !== "normal" ? `mix-blend-mode:${L.blendMode}` : undefined,
    },
    [filter ? h("g", "fx", { filter }, [inner]) : inner],
  );
}

/** Track matte (ED-04): mask built from another layer's rendering. */
function matteMask(ctx: Ctx, L: ResolvedLayer, src: ResolvedLayer | undefined): string {
  const id = `mt_${safe(L.id)}`;
  const mode = L.matte!.mode;
  const content = src && src.active ? [layerNode(ctx, src, "matte_")] : [];
  let kids: VNode[] = content;
  let style = "mask-type:luminance";
  if (mode === "alpha") style = "mask-type:alpha";
  else if (mode === "lumaInverted" || mode === "alphaInverted") {
    // alphaInverted: draw white everywhere, then the matte in black (keeps its alpha).
    // lumaInverted: invert the matte's RGB, transparent areas count as black->white.
    const matrixValues = mode === "alphaInverted" ? "0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0" : "-1 0 0 0 1  0 -1 0 0 1  0 0 -1 0 1  0 0 0 1 0";
    const filter = define(ctx, "filter", `${id}_inv`, { x: -BIG, y: -BIG, width: 2 * BIG, height: 2 * BIG, filterUnits: "userSpaceOnUse", "color-interpolation-filters": "sRGB" }, [h("feColorMatrix", "m", { type: "matrix", values: matrixValues })]);
    kids = [h("path", "bg", { d: BIG_RECT, fill: "#fff" }), h("g", "inv", { filter }, content)];
  }
  return define(ctx, "mask", id, { maskUnits: "userSpaceOnUse", x: -BIG, y: -BIG, width: 2 * BIG, height: 2 * BIG, style }, kids);
}

function sceneBody(ctx: Ctx, scene: ResolvedScene, nested: boolean): VNode[] {
  const byId = new Map(scene.layers.map((l) => [l.id, l]));
  const body: VNode[] = [];
  if (scene.background) body.push(h("rect", "__bg", { x: 0, y: 0, width: scene.width, height: scene.height, fill: scene.background }));
  for (const L of scene.layers) {
    if (!L.active || L.isMatteSource || L.content.type === "null") continue;
    const node = layerNode(ctx, L, "", !nested);
    if (L.matte) node.attrs.mask = matteMask(ctx, L, byId.get(L.matte.layerId));
    body.push(node);
  }
  return body;
}

export function sceneToVNodes(scene: ResolvedScene, measure: MeasureText, { density, shown }: RenderOptions = {}): { defs: VNode[]; body: VNode[] } {
  const ctx: Ctx = { defs: [], measure, scene, shown, view: density ? { width: scene.width, height: scene.height, toFrame: IDENTITY, reach: 0, density } : undefined };
  const body = sceneBody(ctx, scene, false);
  return { defs: ctx.defs, body };
}

/**
 * Renders scenes into an <svg> element. Construct once, call render() per
 * frame. Works in any Chromium page (editor, Playwright, HyperFrames).
 */
export class SvgRenderer {
  readonly svg: SVGSVGElement;
  private defs: SVGDefsElement;
  private body: SVGGElement;
  options: RenderOptions = {};
  constructor(
    container: Element,
    private measure: MeasureText = canvasMeasure,
  ) {
    const doc = container.ownerDocument;
    this.svg = doc.createElementNS(SVG_NS, "svg") as SVGSVGElement;
    this.svg.setAttribute("xmlns", SVG_NS);
    this.svg.style.display = "block";
    this.svg.style.overflow = "hidden";
    this.svg.style.isolation = "isolate";
    this.defs = doc.createElementNS(SVG_NS, "defs") as SVGDefsElement;
    this.body = doc.createElementNS(SVG_NS, "g") as SVGGElement;
    this.svg.append(this.defs, this.body);
    container.appendChild(this.svg);
  }

  /** Draw a scene. Returns false when it looks exactly like the one drawn before it. */
  render(scene: ResolvedScene): boolean {
    const { width, height } = scene;
    const before = domChanges();
    const size = this.options.size ?? 1;
    const frame = { viewBox: `0 0 ${width} ${height}`, width: String(width * size), height: String(height * size) };
    let resized = false;
    for (const [k, v] of Object.entries(frame)) {
      if (this.svg.getAttribute(k) === v) continue;
      this.svg.setAttribute(k, v);
      resized = true;
    }
    const { defs, body } = sceneToVNodes(scene, this.measure, this.options);
    patchChildren(this.defs, defs);
    patchChildren(this.body, body);
    // Reference video: seek to the right media time.
    const videos = this.svg.querySelectorAll("video");
    videos.forEach((v) => {
      const t = Number(v.getAttribute("data-time"));
      if (Number.isFinite(t) && Math.abs(v.currentTime - t) > 0.04) v.currentTime = t;
    });
    return resized || videos.length > 0 || domChanges() !== before;
  }

  /** Local-space bounding box of a layer's content (for selection handles). */
  layerBBox(layerId: string): DOMRect | null {
    const el = this.body.querySelector(`[data-content="${CSS.escape(layerId)}"]`) as SVGGraphicsElement | null;
    if (!el) return null;
    try {
      const b = el.getBBox();
      return b.width || b.height ? b : null;
    } catch {
      return null;
    }
  }

  destroy() {
    this.svg.remove();
  }
}
