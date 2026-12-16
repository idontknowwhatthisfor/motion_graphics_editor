import { describe, expect, it } from "vitest";
import { applyEase } from "../src/core/easing";
import { Editor } from "../src/core/editor";
import { evaluateComposition } from "../src/core/evaluate";
import { parseProject, serializeProject } from "../src/core/project-io";
import { lowerThirdProject } from "../src/core/samples";
import type { Ease, Keyframe, Layer } from "../src/core/types";
import { flattenReasons } from "../src/compiler/fusion";
import { clampShift, curveAt, curvesFor, easeAtKeys, gridLines, splitEase, withPart } from "../src/ui/curves";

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
