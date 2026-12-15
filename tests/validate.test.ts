/**
 * A path point without handles once passed `batch`, made the renderer throw
 * and left the editor window blank (Dec 2026). Nothing malformed may get
 * past a command.
 */
import { describe, expect, it } from "vitest";
import { prepareBatch } from "../mcp/batch";
import { Editor } from "../src/core/editor";
import { evaluateComposition } from "../src/core/evaluate";
import { makeLayer, makeProject } from "../src/core/factory";
import type { Command } from "../src/core/commands";
import type { ShapeLayer } from "../src/core/types";

const SQUARE = { closed: true, points: [[0, 0], [10, 0], [10, 10]].map((p) => ({ p, in: [0, 0], out: [0, 0] })) };
const NO_HANDLES = { closed: true, points: [{ p: [38, 60] }, { p: [84, 88], out: [14, 4] }] };

function setup() {
  const editor = new Editor(makeProject("v"));
  const [{ layerId }] = editor.must({ type: "layer.add", layerType: "shape" }) as { layerId: string }[];
  const [{ geometryId }] = editor.must({ type: "geometry.add", layerId, kind: "path" }) as { geometryId: string }[];
  const [{ maskId }] = editor.must({ type: "mask.add", layerId }) as { maskId: string }[];
  const refused = (cmd: unknown, message: RegExp) => {
    const before = editor.project;
    const r = editor.dispatch(cmd as Command, { source: "claude" });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(message);
    expect(r.error).not.toMatch(/Internal error/);
    expect(editor.project).toBe(before);
  };
  return { editor, layerId, path: `geometry.${geometryId}.path`, maskId, refused };
}

describe("malformed values are refused, and the project is left alone", () => {
  it("path points need p, in and out", () => {
    const { layerId, path, maskId, refused } = setup();
    refused({ type: "prop.set", layerId, path, value: NO_HANDLES }, /point 1 needs "in" as \[x, y\] \(use \[0, 0\] for a corner\)/);
    refused({ type: "prop.set", layerId, path: `masks.${maskId}.path`, value: NO_HANDLES }, /point 1 needs "in"/);
    refused({ type: "prop.setKeyframes", layerId, path, keyframes: [{ t: 0, v: SQUARE }, { t: 1, v: NO_HANDLES }] }, /point 1 needs "in"/);
    refused({ type: "prop.set", layerId, path, value: { points: [] } }, /closed/);
    refused({ type: "prop.set", layerId, path, value: null }, /must be a path/);
    refused({ type: "prop.set", layerId, path }, /must be a path/);
  });

  it("the batch tool call that blanked the editor is refused", () => {
    const { editor, layerId, path } = setup();
    const { commands } = prepareBatch(editor.project, [{ type: "prop.set", layerId, path, value: NO_HANDLES }]);
    expect(editor.dispatch(commands, { source: "claude" }).ok).toBe(false);
  });

  it("paints, geometry kinds and whole layers", () => {
    const { layerId, maskId, refused } = setup();
    refused({ type: "layer.update", layerId, patch: { fill: { paint: { kind: "radial" } } } }, /fill\.paint\.stops/);
    refused({ type: "layer.update", layerId, patch: { fill: null } }, /fill must be an object/);
    refused({ type: "layer.update", layerId, patch: { stroke: { width: { value: "wide" } } } }, /stroke\.width must be a number/);
    refused({ type: "layer.update", layerId, patch: { repeater: { enabled: true } } }, /repeater\.copies/);
    refused({ type: "geometry.add", layerId, kind: "star" }, /Unknown geometry kind: star/);
    refused({ type: "mask.update", layerId, maskId, patch: { path: {} } }, /Cannot patch "path"/);
    refused({ type: "mask.add", layerId, rect: [0, 0] }, /point/);
    refused({ type: "layer.add", layerType: "shape", opts: { position: [5] } }, /position must be \[x, y\]/);
    const broken = makeLayer("shape", { width: 100, height: 100, duration: 1 }) as ShapeLayer;
    broken.geometry = [{ id: "g", kind: "path", path: { value: NO_HANDLES as never } }];
    refused({ type: "layer.add", layer: broken }, /geometry\.0\.path: point 1/);
  });

  it("easings and motion-path handles", () => {
    const { layerId, refused } = setup();
    const at = { layerId, path: "transform.position" };
    refused({ type: "prop.setKeyframes", ...at, keyframes: [{ t: 0, v: [0, 0], ease: { kind: "bounce" } }] }, /Easing/);
    refused({ type: "prop.setKeyframes", ...at, keyframes: [{ t: 0, v: [0, 0], spatialOut: [1] }] }, /spatialOut must be \[x, y\]/);
  });
});

it("a layer whose path has an old, unknown kind name stays editable", () => {
  const { editor, layerId } = setup();
  const old = makeLayer("shape", { width: 100, height: 100, duration: 1 }) as ShapeLayer;
  old.geometry = [{ id: "g", kind: "star" as "path", path: { value: SQUARE as never } }];
  editor.must({ type: "layer.add", layer: old });
  editor.must({ type: "layer.update", layerId: old.id, patch: { name: "Force arrow" } });
  expect(layerId).not.toBe(old.id);
});

it("well-formed paths, gradients and operators still work and draw", () => {
  const { editor, layerId, path } = setup();
  const stops = [{ offset: 0, color: { value: "#ffffff" } }, { offset: 1, color: { value: "#000000" } }];
  editor.must([
    { type: "prop.set", layerId, path, value: SQUARE as never },
    { type: "layer.update", layerId, patch: { fill: { paint: { kind: "radial", stops, start: { value: [0, 0] }, end: { value: [9, 0] } } } } },
    { type: "shape.addOperator", layerId, operator: "repeater" },
    { type: "layer.update", layerId, patch: { repeater: { enabled: false }, stroke: { paint: { color: "#ff0000" } } } },
  ]);
  expect(() => evaluateComposition(editor.project, editor.project.compositions[0], 0)).not.toThrow();
});
