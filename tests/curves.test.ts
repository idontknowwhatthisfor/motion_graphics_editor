import { describe, expect, it } from "vitest";
import { applyEase } from "../src/core/easing";
import { Editor } from "../src/core/editor";
import { evaluateComposition } from "../src/core/evaluate";
import { rawValueAt } from "../src/core/interpolate";
import { getProp } from "../src/core/props";
import { parseProject, serializeProject } from "../src/core/project-io";
import { lowerThirdProject } from "../src/core/samples";
import type { Ease, Keyframe, Layer } from "../src/core/types";
import { flattenReasons } from "../src/compiler/fusion";
import { clampShift, curveAt, curvesFor, easeAtKeys, formulaAt, formulaFor, formulaKeys, gridLines, justBefore, readsKeyframes, withFormulas, splitEase, withPart } from "../src/ui/curves";

const kf = (id: string, t: number, v: number | [number, number] | string, ease: Ease = { kind: "linear" }) => ({ id, t, v, ease }) as Keyframe;
const label = (p: string) => p;

describe("curves of a layer", () => {
  const layer = (scale: [number, number][], rot = 0) =>
    ({ transform: { scale: { value: scale[0], keyframes: scale.map((v, i) => kf(`s${i}`, i, v)) }, rotation: { value: rot } } }) as unknown as Layer;

  it("an even scale is one curve until it is split or uneven", () => {
    const kinds = (l: Layer, split?: boolean) => curvesFor(l, ["transform.scale", "transform.rotation"], label, split).map((c) => c.kind);
    expect(kinds(layer([[100, 100], [150, 150]]))).toEqual(["xy", "number"]);
    expect(kinds(layer([[100, 100], [150, 150]]), true)).toEqual(["x", "y", "number"]);
    expect(kinds(layer([[100, 100], [150, 90]]))).toEqual(["x", "y", "number"]);
  });

  it("reads and writes only its own half", () => {
    const l = layer([[100, 50], [200, 90]]);
    const [x, y] = curvesFor(l, ["transform.scale"], label);
    expect(curveAt(x, l.transform.scale, 0.5)).toBe(150);
    expect(curveAt(y, l.transform.scale, 0.5)).toBe(70);
    expect(withPart(y, [1, 2], 9)).toEqual([1, 9]);
  });

  it("colours count up one step per keyframe", () => {
    const p = { value: "#000000", keyframes: [kf("a", 0, "#000000"), kf("b", 1, "#ffffff", { kind: "hold" }), kf("c", 2, "#ff0000")] };
    const c = { id: "c", path: "color", label: "", kind: "progress" as const, color: "" };
    expect([0, 0.5, 1.5, 2].map((t) => curveAt(c, p as never, t))).toEqual([0, 0.5, 1, 2]);
  });

  it("a hold steps straight up: the panel samples it just before the next keyframe", () => {
    const p = { value: 0, keyframes: [kf("a", 0, 10, { kind: "hold" }), kf("b", 1, 90)] };
    const c = { id: "c", path: "rotation", label: "", kind: "number" as const, color: "" };
    expect([justBefore(1), 1].map((t) => curveAt(c, p, t))).toEqual([10, 90]);
    expect(1 - justBefore(1)).toBeLessThan(1e-5); // far less than the width of the line
  });
});

describe("keyframe edits", () => {
  const kfs = [kf("a", 1, 0), kf("b", 2, 10), kf("c", 3, 0)];
  it("keyframes cannot pass or land on one that stays, or leave the comp", () => {
    expect(clampShift(kfs, new Set(["b"]), 5, 0.1, 10)).toBeCloseTo(0.9);
    expect(clampShift(kfs, new Set(["b"]), -5, 0.1, 10)).toBeCloseTo(-0.9);
    expect(clampShift(kfs, new Set(["b", "c"]), 20, 0.1, 10)).toBe(7);
    expect(clampShift(kfs, new Set(["a", "b", "c"]), -5, 0.1, 10)).toBe(-1);
  });

  it("ease in shapes the segment before, ease out the one after", () => {
    expect(easeAtKeys(kfs, new Set(["b"]), "in")).toEqual([{ id: "a", ease: { kind: "bezier", x1: 1 / 3, y1: 1 / 3, x2: 0.58, y2: 1 } }]);
    expect(easeAtKeys(kfs, new Set(["b"]), "out").map((c) => c.id)).toEqual(["b"]);
    const all = easeAtKeys(kfs, new Set(["a", "b", "c"]), "inOut");
    expect(all).toEqual(["a", "b"].map((id) => ({ id, ease: { kind: "bezier", x1: 0.42, y1: 0, x2: 0.58, y2: 1 } })));
    const eased = kfs.map((k) => ({ ...k, ease: all.find((c) => c.id === k.id)?.ease ?? k.ease }));
    expect(easeAtKeys(eased, new Set(["a", "b", "c"]), "linear").every((c) => c.ease.kind === "linear")).toBe(true);
  });

  it("a keyframe added on a curve leaves its shape alone", () => {
    const e: Ease = { kind: "bezier", x1: 0.7, y1: -0.3, x2: 0.2, y2: 1.2 };
    const u = 0.35;
    const mid = applyEase(e, u);
    const [a, b] = splitEase(e, u);
    for (let x = 0.02; x < 1; x += 0.02) {
      const v = x < u ? mid * applyEase(a, x / u) : mid + (1 - mid) * applyEase(b, (x - u) / (1 - u));
      expect(v).toBeCloseTo(applyEase(e, x), 4);
    }
  });

  it("axis lines are round numbers", () => {
    expect(gridLines(-3, 104)).toEqual([0, 25, 50, 75, 100]);
    expect(gridLines(5, 5)).toEqual([]);
  });
});

describe("formulas", () => {
  const setup = (expression: string, path = "transform.opacity") => {
    const ed = new Editor(lowerThirdProject());
    const comp = () => ed.project.compositions.find((c) => c.id === ed.project.activeCompId)!;
    const id = (ed.dispatch({ type: "layer.add", layerType: "shape", opts: {} } as never).results[0] as { layerId: string }).layerId;
    expect(ed.dispatch({ type: "prop.setExpression", layerId: id, path, expression } as never).error).toBeUndefined();
    const layer = comp().layers.find((l) => l.id === id)!;
    return { ed, comp: comp(), layer, f: formulaFor(ed.project, comp(), layer, path), c: curvesFor(layer, [path], label)[0] };
  };

  it("the curve matches what is rendered, frame by frame", () => {
    const { ed, comp, layer, f, c } = setup("easeOut(ease(time, 1.1, 2.9, 0, 100), 10, 16, 0, 100) * easeOut(time, 3.0, 3.5, 1, 0.5)");
    for (let i = 0; i < comp.duration * comp.fps; i += 7) {
      const t = i / comp.fps;
      const drawn = evaluateComposition(ed.project, comp, t).layers.find((l) => l.id === layer.id)!.opacity;
      expect(formulaAt(c, f, t) / 100).toBeCloseTo(drawn, 6);
    }
    expect([0, 2.5, 4].map((t) => Math.round(formulaAt(c, f, t)))).toEqual([0, 100, 50]);
    expect(formulaFor(ed.project, comp, layer, "transform.opacity")).toBe(f); // cached
  });

  it.each([
    ["easeOut(ease(time, 1.1, 2.9, 0, 100), 10, 16, 0, 100) * easeOut(ease(time, 7.0, 7.9, 0, 100), 10, 16, 1, 0) * easeOut(time, 3.0, 3.5, 1, 0.5)", "transform.opacity", 8],
    ["clamp(ease(time, 1.1, 2.9, 0, 100), 10, 100)", "trim.end", 6],
    ["linear(time, 1, 2, 0, 100)", "transform.rotation", 2],
    ["[easeOut(time, 0, 1, 0, 500), ease(time, 0.5, 2, 900, 100)]", "transform.position", 16],
    ["wiggle(2, 30)", "transform.rotation", 200],
    ["40", "transform.rotation", 1],
  ])("keyframes made from %s follow it on every frame", (expression, path, most) => {
    const { ed, comp, layer, f } = setup(expression, path);
    const keys = formulaKeys(f);
    expect(keys.length).toBeLessThanOrEqual(most);
    if (keys.length === 1) expect(keys[0].t).toBe(0);
    const r = ed.dispatch([
      { type: "prop.setKeyframes", layerId: layer.id, path, keyframes: keys },
      { type: "prop.setExpression", layerId: layer.id, path, expression: null },
    ]);
    expect(r.error).toBeUndefined();
    const now = getProp(ed.project.compositions.find((c) => c.id === comp.id)!.layers.find((l) => l.id === layer.id)!, path)!;
    expect(now.expression).toBeUndefined();
    const flat = (v: unknown) => (Array.isArray(v) ? v : [v]) as number[];
    const size = Math.max(...flat(f.values[0]).map((_, d) => Math.max(...f.values.map((v) => flat(v)[d])) - Math.min(...f.values.map((v) => flat(v)[d]))));
    f.values.forEach((v, i) => {
      const got = flat(rawValueAt(now, i / comp.fps));
      flat(v).forEach((x, d) => expect(Math.abs(got[d] - x)).toBeLessThan(size * 0.006 + 0.002));
    });
  });

  it("fitted easing never dips or overshoots between frames, so stretching a move is safe", () => {
    for (const len of [0.07, 0.13, 0.2, 0.5, 2]) {
      const { f } = setup(`easeOut(ease(time, 1.11, 1.11 + ${len}, 0, 100), 10, 16, 0, 100) * ease(time, 4.03, 4.03 + ${len}, 1, 0)`);
      for (const k of formulaKeys(f)) {
        let last = 0;
        for (let u = 0; u <= 1.0001; u += 0.01) {
          const p = applyEase(k.ease, Math.min(1, u));
          expect(p).toBeGreaterThanOrEqual(last - 1e-4);
          expect(p).toBeLessThanOrEqual(1 + 1e-4);
          last = p;
        }
      }
    }
  });

  it("lists formula-driven properties that have no row of their own", () => {
    const { layer } = setup("linear(time, 0, 1, 0, 100)", "trim.end");
    expect(withFormulas(layer, ["transform.opacity"])).toEqual(["transform.opacity", "trim.end"]);
  });

  it("splits a scale formula, which may differ in x and y, and knows when keyframes count", () => {
    const { layer, f } = setup("[100, 50 + time * 10]", "transform.scale");
    const [x, y] = curvesFor(layer, ["transform.scale"], label);
    expect([formulaAt(x, f, 2), formulaAt(y, f, 2)].map(Math.round)).toEqual([100, 70]);
    expect(["value * 2", 'loopOut("cycle")', "wiggle(2, 30)", "easeOut(time, 0, 1, 0, 100)"].map(readsKeyframes)).toEqual([true, true, true, false]);
  });
});

describe("crop", () => {
  const setup = () => {
    const ed = new Editor(lowerThirdProject());
    const r = ed.dispatch({ type: "layer.add", layerType: "solid", opts: { width: 400, height: 200 } } as never);
    const id = (r.results[0] as { layerId: string }).layerId;
    const comp = () => ed.project.compositions.find((c) => c.id === ed.project.activeCompId)!;
    const mask = (t: number) => evaluateComposition(ed.project, comp(), t).layers.find((l) => l.id === id)!.masks.find((m) => m.id === "crop");
    return { ed, id, comp, mask };
  };

  it("animates, cuts only the chosen sides, and survives saving", () => {
    const { ed, id, mask } = setup();
    expect(ed.dispatch({ type: "layer.update", layerId: id, patch: { crop: {} } }).ok).toBe(true);
    expect(mask(0)).toBeUndefined();
    ed.dispatch([
      { type: "keyframe.add", layerId: id, path: "crop.left", t: 0, v: 0 },
      { type: "keyframe.add", layerId: id, path: "crop.left", t: 2, v: 300 },
      { type: "prop.set", layerId: id, path: "crop.bottom", value: 50 },
    ]);
    expect(mask(1)!.d).toBe("M150 -50000L50400 -50000L50400 150L150 150L150 -50000Z");
    const again = parseProject(serializeProject(ed.project));
    const l = again.compositions.flatMap((c) => c.layers).find((x) => x.id === id)!;
    expect(l.crop!.left.keyframes).toHaveLength(2);
    expect(flattenReasons(l, again)).toContain("crop");
  });

  it("cropping everything hides the layer instead of turning inside out", () => {
    const { ed, id, mask } = setup();
    ed.dispatch({ type: "layer.update", layerId: id, patch: { crop: { left: 300, right: 300 } } });
    expect(mask(0)!.d).toBe("");
  });

  it("refuses text and unknown sides", () => {
    const { ed, id, comp } = setup();
    const text = comp().layers.find((l) => l.type === "text")!.id;
    expect(ed.dispatch({ type: "layer.update", layerId: text, patch: { crop: {} } }).error).toMatch(/precompose/);
    expect(ed.dispatch({ type: "layer.update", layerId: id, patch: { crop: { middle: 3 } } }).error).toMatch(/Unknown crop/);
    expect(ed.dispatch({ type: "layer.update", layerId: id, patch: { crop: { left: "x" } } }).ok).toBe(false);
  });
});
