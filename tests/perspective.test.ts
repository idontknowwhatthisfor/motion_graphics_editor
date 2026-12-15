import { describe, expect, it } from "vitest";
import { Editor, evaluateComposition, makeProject, parseProject, serializeProject } from "../src/core";
import { sceneToVNodes } from "../src/render/renderer";

function setup() {
  const ed = new Editor(makeProject());
  const { layerId: shape } = ed.must({ type: "layer.add", layerType: "shape" })[0] as { layerId: string };
  const { layerId } = ed.must({ type: "comp.precompose", layerIds: [shape] })[0] as { layerId: string };
  const draw = (t = 0) => JSON.stringify(sceneToVNodes(evaluateComposition(ed.project, ed.project.compositions[0], t), (s) => s.length * 40));
  return { ed, layerId, draw };
}

describe("3D tilt of nested comps", () => {
  it("fills in defaults, animates, undoes and survives saving", () => {
    const { ed, layerId, draw } = setup();
    const flat = draw();
    expect(flat).toContain("clip-path");
    ed.must({ type: "layer.update", layerId, patch: { perspective: { tiltX: 20 } } });
    expect(draw()).toContain("perspective(1800px) rotateX(20deg) rotateY(0deg)");
    expect(draw()).not.toContain("clip-path");
    ed.must({ type: "prop.setKeyframes", layerId, path: "perspective.tiltX", keyframes: [{ t: 0, v: 0 }, { t: 1, v: 30 }] });
    expect(draw(0.5)).toContain("rotateX(15deg)");
    expect(parseProject(serializeProject(ed.project)).compositions).toEqual(ed.project.compositions);
    ed.must({ type: "layer.update", layerId, patch: { perspective: null } });
    expect(draw()).toBe(flat);
    ed.undo();
    expect(draw(0.5)).toContain("rotateX(15deg)");
  });

  it("adds lens blur that grows with tilt and aperture", () => {
    const { ed, layerId, draw } = setup();
    ed.must({ type: "layer.update", layerId, patch: { perspective: { dof: {} } } });
    expect(draw()).not.toContain("lens_"); // flat: everything is at one depth
    const widest = () => Math.max(...[...draw().matchAll(/"dx":(-?[\d.]+)/g)].map((m) => Number(m[1])));
    ed.must({ type: "prop.set", layerId, path: "perspective.tiltX", value: 25 });
    const open = widest();
    ed.must({ type: "prop.set", layerId, path: "perspective.dof.fStop", value: 2.8 });
    expect(open).toBeGreaterThan(widest());
    expect(() => ed.must({ type: "layer.update", layerId, patch: { perspective: { dof: { blur: 3 } } } })).toThrow(/Unknown depth of field/);
    ed.must({ type: "layer.update", layerId, patch: { perspective: { dof: null } } });
    expect(draw()).not.toContain("lens_");
    expect(draw()).toContain("rotateX(25deg)");
  });

  it("refuses other layers, unknown settings and bad values", () => {
    const { ed, layerId } = setup();
    const { layerId: text } = ed.must({ type: "layer.add", layerType: "text" })[0] as { layerId: string };
    const upd = (id: string, perspective: unknown) => () => ed.must({ type: "layer.update", layerId: id, patch: { perspective } });
    expect(upd(text, { tiltX: 10 })).toThrow(/nested comp/);
    expect(upd(layerId, { tilt: 10 })).toThrow(/Unknown perspective setting/);
    expect(upd(layerId, { tiltX: "#fff" })).toThrow(/must be a number/);
    expect(upd(layerId, 12)).toThrow();
  });
});
