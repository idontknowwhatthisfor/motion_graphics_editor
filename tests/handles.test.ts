import { describe, expect, it } from "vitest";
import { apply, layerMatrix, multiply, type Mat } from "../src/core/geometry";
import { Editor } from "../src/core/editor";
import { evaluateComposition, withExpressions, worldMatrix } from "../src/core/evaluate";
import { lowerThirdProject } from "../src/core/samples";
import type { Vec2 } from "../src/core/types";
import { anchorShift, bounds, roundAngle, scaleTo, snapAxis, stops, turn } from "../src/ui/handles";

const near = (a: Vec2, b: Vec2, tol: number) => {
  expect(Math.abs(a[0] - b[0])).toBeLessThan(tol);
  expect(Math.abs(a[1] - b[1])).toBeLessThan(tol);
};

describe("scale handles", () => {
  const anchor: Vec2 = [10, -5];
  const handle: Vec2 = [100, 50];
  const parent: Mat = layerMatrix([0, 0], [300, 200], [150, 80], 25);
  const world = (scale: Vec2) => multiply(parent, layerMatrix(anchor, [40, 60], scale, 33));

  it("puts the handle under the pointer, also when rotated inside a scaled parent", () => {
    const matrix = world([120, 70]);
    const target: Vec2 = [apply(matrix, handle)[0] + 60, apply(matrix, handle)[1] + 35];
    const scale = scaleTo({ matrix, anchor, scale: [120, 70], handle, f: [1, 1], target, proportional: false });
    near(apply(world(scale), handle), target, 0.3); // scale is rounded to 0.1 %
    near(apply(world(scale), anchor), apply(matrix, anchor), 1e-6);
  });

  it("side handles change one axis; Shift keeps the proportions", () => {
    const matrix = layerMatrix([0, 0], [0, 0], [100, 50], 0);
    const o = { matrix, anchor: [0, 0] as Vec2, scale: [100, 50] as Vec2, handle: [100, 0] as Vec2, f: [1, 0.5] as Vec2, target: [200, 30] as Vec2 };
    expect(scaleTo({ ...o, proportional: false })).toEqual([200, 50]);
    expect(scaleTo({ ...o, proportional: true })).toEqual([200, 100]);
  });

  it("flips past the anchor but never becomes flat, and ignores an axis with no length", () => {
    const o = { matrix: layerMatrix([0, 0], [0, 0], [100, 100], 0), anchor: [0, 0] as Vec2, scale: [100, 100] as Vec2, f: [1, 1] as Vec2, proportional: false };
    expect(scaleTo({ ...o, handle: [100, 100], target: [-50, 0] })).toEqual([-50, 1]);
    expect(scaleTo({ ...o, handle: [100, 0], target: [50, 70] })).toEqual([50, 100]);
  });
});

describe("rotate and anchor handles", () => {
  it("keeps counting through more than one full turn", () => {
    let total = 0;
    const at = (deg: number): Vec2 => [Math.cos((deg * Math.PI) / 180), Math.sin((deg * Math.PI) / 180)];
    for (let d = 0; d < 450; d += 10) total += turn([0, 0], at(d), at(d + 10));
    expect(roundAngle(total, false)).toBe(450);
    expect(roundAngle(52, true)).toBe(45);
  });

  it("moving the anchor leaves the layer where it is", () => {
    const scale: Vec2 = [140, -60];
    const before = layerMatrix([5, 6], [300, 200], scale, 40);
    const by = anchorShift([25, -16], scale, 40);
    const after = layerMatrix([30, -10], [300 + by[0], 200 + by[1]], scale, 40);
    near(apply(before, [77, 12]), apply(after, [77, 12]), 1e-6);
  });
});

describe("layers moved by formulas", () => {
  it("the box is where the layer is drawn, also under a formula-driven parent", () => {
    const ed = new Editor(lowerThirdProject());
    const add = () => (ed.dispatch({ type: "layer.add", layerType: "shape", opts: { position: [100, 100] } } as never).results[0] as { layerId: string }).layerId;
    const [parent, child] = [add(), add()];
    ed.dispatch([
      { type: "layer.update", layerId: child, patch: { parentId: parent } },
      { type: "prop.setExpression", layerId: parent, path: "transform.position", expression: "[800, 500]" },
      { type: "prop.setExpression", layerId: parent, path: "transform.rotation", expression: "time * 30" },
      { type: "prop.setExpression", layerId: child, path: "transform.scale", expression: "value * 2" },
    ]);
    const comp = ed.project.compositions.find((c) => c.id === ed.project.activeCompId)!;
    for (const id of [parent, child]) {
      const drawn = evaluateComposition(ed.project, comp, 1).layers.find((l) => l.id === id)!.matrix;
      expect(withExpressions(comp, ed.project.brand, () => worldMatrix(comp, comp.layers.find((l) => l.id === id)!, 1))).toEqual(drawn);
    }
  });
});

describe("snapping", () => {
  it("takes the nearest line in reach, or none", () => {
    const b = bounds([[96, 10], [196, 60]]);
    expect(stops(b, 0)).toEqual([96, 146, 196]);
    expect(snapAxis(stops(b, 0), [100, 148], 6)).toEqual({ delta: 2, at: 148 });
    expect(snapAxis(stops(b, 0), [120], 6)).toBeNull();
  });
});
