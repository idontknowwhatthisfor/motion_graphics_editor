/**
 * Times are seconds and a nested comp's time is a sum of them, so float noise
 * can put a frame a hair before the layer or keyframe that starts on it
 * (3/30 comes out as 0.09999999999999998). What starts on frame n has to
 * start on frame n.
 */
import { describe, expect, it } from "vitest";
import { Editor, evaluateComposition, makeComposition, makeProject, type LayerType, type ResolvedScene } from "../src/core";

const LAYERS = 40;
const LENGTH = 48; // frames in the inner comp

const add = (ed: Editor, compId: string, layerType: LayerType, opts: any) => ed.must({ type: "layer.add", compId, layerType, opts });

/** A comp with a two-frame layer starting on every frame, a hold key on every frame, hold loops and a time formula. */
function setup(fps: number) {
  const size = { width: 100, height: 100, fps };
  const ed = new Editor({ ...makeProject(), compositions: [makeComposition({ id: "main", ...size, duration: 400 / fps })], activeCompId: "main" });
  for (const id of ["outer", "inner"]) ed.must({ type: "comp.create", comp: { id, name: id, ...size, duration: id === "inner" ? LENGTH / fps : 400 / fps }, activate: false });
  for (let n = 0; n < LAYERS; n++) add(ed, "inner", "null", { id: `from${n}`, inPoint: n / fps, outPoint: (n + 2) / fps });
  const holds = (id: string, frames: number[]) => {
    add(ed, "inner", "null", { id });
    ed.must({ type: "prop.setKeyframes", compId: "inner", layerId: id, path: "transform.position", keyframes: frames.map((n) => ({ t: n / fps, v: [n, 0], ease: { kind: "hold" as const } })) });
  };
  holds("hold", [...Array(LENGTH).keys()]);
  holds("loop", [0, 1, 3]);
  ed.must({ type: "prop.setExpression", compId: "inner", layerId: "loop", path: "transform.position", expression: 'loopOut("cycle")' });
  holds("lead", [LENGTH - 4, LENGTH - 3, LENGTH - 1]);
  ed.must({ type: "prop.setExpression", compId: "inner", layerId: "lead", path: "transform.position", expression: 'loopIn("cycle")' });
  add(ed, "inner", "null", { id: "formula" });
  ed.must({ type: "prop.setExpression", compId: "inner", layerId: "formula", path: "transform.position", expression: `[floor(time * ${fps} + 0.0001) + (time >= 13 / ${fps} ? 1000 : 0), 0]` });
  return ed;
}

/** What frame n of the inner comp has to show. */
function check(scene: ResolvedScene | null, n: number, where: string) {
  expect(scene, `${where}: the comp itself`).not.toBeNull();
  const get = (id: string) => scene!.layers.find((l) => l.id.endsWith(id))!;
  const shown = scene!.layers.filter((l) => l.active && /from\d+$/.test(l.id)).map((l) => Number(/\d+$/.exec(l.id)![0]));
  const want = [n - 1, n].filter((k) => k >= 0 && k < LAYERS);
  const x = (id: string) => get(id).matrix[4];
  expect({ shown: shown.sort((a, b) => a - b), hold: x("hold"), loop: x("loop"), lead: x("lead"), formula: x("formula") }, where).toEqual({
    shown: want,
    hold: n,
    loop: n <= 3 ? [0, 1, 1, 3][n] : [0, 1, 1][n % 3],
    lead: n >= LENGTH - 4 ? LENGTH - [4, 3, 3, 1][n - LENGTH + 4] : LENGTH - [1, 3, 3][(LENGTH - 1 - n) % 3],
    formula: n + (n >= 13 ? 1000 : 0),
  });
}
const nested = (s: ResolvedScene, id: string) => (s.layers.find((l) => l.id.endsWith(id))!.content as { scene: ResolvedScene | null }).scene;

describe("what starts on frame n starts on frame n", () => {
  for (const fps of [24, 25, 30, 60]) {
    it(`in a comp and in nested comps, at ${fps} fps`, () => {
      const ed = setup(fps);
      const at = (compId: string, frame: number) => evaluateComposition(ed.project, ed.project.compositions.find((c) => c.id === compId)!, frame / fps);
      for (let n = 0; n < LENGTH; n++) check(at("inner", n), n, `frame ${n} on its own`);
      for (const start of [0, 1, 7, 10, 37, 101])
        for (const skip of [0, 3, 11]) {
          // One comp deep, then the same inside another comp with offsets of its own.
          const nest = (id: string, inComp: string, compId: string, from: number, timeOffset: number) => {
            add(ed, inComp, "precomp", { id, compId, inPoint: from / fps });
            ed.must({ type: "layer.update", compId: inComp, layerId: id, patch: { timeOffset: timeOffset / fps } });
          };
          nest("once", "outer", "inner", start, skip);
          nest("twice", "main", "outer", 7, 5);
          for (let n = skip; n < LENGTH; n++) {
            const where = `frame ${n}, comp from ${start} skipping ${skip}`;
            check(nested(at("outer", start + n - skip), "once"), n, where);
            if (start + n - skip >= 5) check(nested(nested(at("main", 7 + start + n - skip - 5), "twice")!, "once"), n, `${where}, nested twice`);
          }
          // The comp ends with its own length: not a frame later.
          expect(nested(at("outer", start + LENGTH - skip), "once")).toBeNull();
          ed.must({ type: "layer.delete", compId: "outer", layerIds: ["once"] });
          ed.must({ type: "layer.delete", compId: "main", layerIds: ["twice"] });
        }
    });

    it(`when the layer's own times carry noise, or the time is rounded, at ${fps} fps`, () => {
      const ed = setup(fps);
      const inner = () => ed.project.compositions.find((c) => c.id === "inner")!;
      const ids = inner().layers.map((l) => l.id);
      const near = (frame: number) => evaluateComposition(ed.project, inner(), Math.round((frame / fps) * 1e6) / 1e6); // GSAP rounds like this (HyperFrames)
      for (let n = 0; n < LENGTH; n++) check(near(n), n, `rounded frame ${n}`);
      for (let i = 0; i < 7; i++) ed.must({ type: "layer.shiftTime", compId: "inner", layerIds: ids, delta: 1 / fps }); // moves in, out and keyframes
      ed.must({ type: "layer.shiftTime", compId: "inner", layerIds: ids, delta: -7 / fps });
      for (let n = 0; n < LENGTH; n++) check(evaluateComposition(ed.project, inner(), n / fps), n, `shifted, frame ${n}`);
    });
  }

  it("but nothing starts early: a time clearly between two frames waits for the next one", () => {
    const ed = new Editor({ ...makeProject(), compositions: [makeComposition({ id: "main", fps: 24, duration: 2 })], activeCompId: "main" });
    add(ed, "main", "null", { id: "a", inPoint: 10 / 24 + 1e-4, outPoint: 20 / 24 - 1e-4 });
    ed.must({ type: "prop.setKeyframes", layerId: "a", path: "transform.rotation", keyframes: [{ t: 0, v: 0, ease: { kind: "hold" } }, { t: 10 / 24 + 1e-4, v: 90, ease: { kind: "hold" } }] });
    const L = (f: number) => evaluateComposition(ed.project, ed.project.compositions[0], f / 24).layers[0];
    expect([10, 11, 19, 20].map((f) => L(f).active)).toEqual([false, true, true, false]);
    expect([10, 11].map((f) => Math.round(L(f).matrix[1]))).toEqual([0, 1]);
  });
});
