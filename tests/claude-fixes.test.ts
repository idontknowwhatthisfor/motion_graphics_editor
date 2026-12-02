/**
 * Problems Claude reported while building a dashboard project (Dec 2026):
 * commands that dropped input, defaults that needed fixing, batch limits,
 * project switches and the Auto-keep surprise. One test per report.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { beforeEach, describe, expect, it } from "vitest";
import { prepareBatch } from "../mcp/batch";
import { LocalPort } from "../mcp/port";
import { registerTools, SERVER_INSTRUCTIONS, type Look } from "../mcp/tools";
import { Editor } from "../src/core/editor";
import { evaluateComposition } from "../src/core/evaluate";
import { makeProject } from "../src/core/factory";
import { ellipseToD } from "../src/core/geometry";
import { parseProject, serializeProject } from "../src/core/project-io";
import type { ShapeLayer, TextLayer } from "../src/core/types";
import { withFallback } from "../src/render/renderer";

let editor: Editor;
let port: LocalPort;
let client: Client;
let fontsAsked: string[][] = [];
const fakePng = Buffer.from("89504e470d0a1a0a", "hex");

async function call(name: string, args: Record<string, unknown> = {}) {
  const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { type: string; text?: string }[] };
  const text = r.content.find((c) => c.type === "text")?.text;
  if (r.isError) throw new Error(text);
  return JSON.parse(text ?? "null");
}
const comp0 = () => editor.project.compositions[0];
const layer = <T,>(id: string, ci = 0) => editor.project.compositions[ci].layers.find((l) => l.id === id) as T;

beforeEach(async () => {
  editor = new Editor(makeProject("fixes"));
  port = new LocalPort(editor, "fesgas_dms");
  fontsAsked = [];
  const look: Look = {
    measure: async (_p, _d, _c, _t, ids) => ids.map((layerId) => ({ layerId, bounds: { x: 0, y: 0, width: 10, height: 10 }, localBounds: null })),
    fonts: async (lists) => {
      fontsAsked.push(lists);
      return { checks: lists.map((family) => ({ family, available: !/Montserrat/.test(family), uses: /Montserrat/.test(family) ? "sans-serif" : family })), installed: ["Helvetica Neue", "Poppins"] };
    },
  };
  const server = new McpServer({ name: "t", version: "0" }, { instructions: SERVER_INSTRUCTIONS });
  registerTools(server, port, async (_p, _d, _c, times) => times.map(() => fakePng), async () => fakePng, look);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  client = new Client({ name: "test", version: "0" });
  await client.connect(b);
});

describe("commands no longer drop or mangle input", () => {
  it("comp.create honours name, fps and duration given on the command", async () => {
    await call("batch", { commands: [{ type: "comp.create", name: "Fira card", fps: 24, duration: 6, width: 800, height: 400 }] });
    const c = editor.project.compositions[1];
    expect([c.name, c.fps, c.duration, c.width, c.height]).toEqual(["Fira card", 24, 6, 800, 400]);
    expect(editor.project.activeCompId).toBe(c.id);
    // ...and inside `comp` as before; a wrong key there is an error.
    editor.must({ type: "comp.create", comp: { name: "Inner", fps: 25 } });
    expect(editor.project.compositions[2].fps).toBe(25);
    expect(() => editor.must({ type: "comp.create", comp: { name: "x", framerate: 24 } as never })).toThrow(/does not know "framerate"/);
  });

  it("layer.add uses roundness and stroke options, and refuses options it does not know", async () => {
    const { results } = await call("batch", { commands: [{ type: "layer.add", layerType: "shape", opts: { size: [300, 120], roundness: 24, strokeColor: "#22c55e", strokeWidth: 6, fill: false } }] });
    const l = layer<ShapeLayer>(results[0].layerId);
    expect(l.geometry[0].kind === "rect" && l.geometry[0].roundness.value).toBe(24);
    expect([l.stroke.enabled, l.stroke.width.value, l.fill.enabled]).toEqual([true, 6, false]);
    expect(l.stroke.paint.kind === "solid" && l.stroke.paint.color.value).toBe("#22c55e");
    // Options on the command itself are moved into opts.
    const r2 = await call("batch", { commands: [{ type: "layer.add", layerType: "shape", roundness: 8 }] });
    const g = layer<ShapeLayer>(r2.results[0].layerId).geometry[0];
    expect(g.kind === "rect" && g.roundness.value).toBe(8);
    await expect(call("batch", { commands: [{ type: "layer.add", layerType: "shape", opts: { cornerRadius: 8 } }] })).rejects.toThrow(/does not know the option "cornerRadius"/);
    // add_layer takes them too.
    const { layerId } = await call("add_layer", { type: "shape", roundness: 12 });
    const g2 = layer<ShapeLayer>(layerId).geometry[0];
    expect(g2.kind === "rect" && g2.roundness.value).toBe(12);
  });

  it("a plain hex for stroke.paint.color sets the value instead of breaking the property", async () => {
    const { layerId } = await call("add_layer", { type: "shape", shape: "ellipse", size: [200, 200] });
    await call("update_layer", { layerId, patch: { stroke: { enabled: true, paint: { color: "#ff8800" } }, fill: { enabled: false } } });
    const l = layer<ShapeLayer>(layerId);
    expect(l.stroke.paint.kind === "solid" && l.stroke.paint.color).toEqual({ value: "#ff8800" });
    const scene = evaluateComposition(editor.project, comp0(), 0);
    const c = scene.layers.find((x) => x.id === layerId)!.content;
    expect(c.type === "shape" && c.stroke?.paint).toEqual({ kind: "solid", color: "#ff8800" });
    await expect(call("update_layer", { layerId, patch: { stroke: { paint: { color: "orange" } } } })).rejects.toThrow(/#rrggbb/);
    await call("set_keyframes", { layerId, path: "stroke.width", keyframes: [{ time: 0, value: 1 }, { time: 1, value: 8 }] });
    await expect(call("update_layer", { layerId, patch: { stroke: { width: 3 } } })).rejects.toThrow(/animated/);
  });

  it("animator.add in a batch builds the reveal", async () => {
    const { results } = await call("batch", {
      commands: [
        { type: "layer.add", layerType: "text", ref: "topic", opts: { text: "Revenue" } },
        { type: "animator.add", layerId: "$topic", preset: "slideUp", reveal: { start: 0.5, duration: 0.8, ease: "easeOutCubic" } },
      ],
    });
    const t = layer<TextLayer>(results[0].layerId);
    const kfs = t.animators[0].selector.start.keyframes!;
    expect(kfs.map((k) => [k.t, k.v])).toEqual([[0.5, 0], [1.3, 100]]);
    expect(kfs[0].ease.kind).toBe("bezier");
    // The text is visible once revealed.
    const after = evaluateComposition(editor.project, comp0(), 2).layers.find((l) => l.id === t.id)!.content;
    expect(after.type === "text" && after.chars!.every((c) => c.opacity === 1)).toBe(true);
  });

  it("a precomp layer can be added in a batch (nestedCompId or opts.compId)", async () => {
    const main = comp0().id;
    const r = await call("batch", {
      compId: main,
      commands: [
        { type: "comp.create", ref: "card", name: "Card", width: 600, height: 300, activate: false },
        { type: "layer.add", compId: "$card.compId", layerType: "solid", opts: { color: "#111111" } },
        { type: "layer.add", layerType: "precomp", nestedCompId: "$card.compId", ref: "c1" },
        { type: "layer.add", layerType: "precomp", opts: { compId: "$card.compId" }, ref: "c2" },
      ],
    });
    const l1 = layer<{ type: string; compId: string }>(r.refs.c1);
    expect([l1.type, l1.compId]).toEqual(["precomp", r.refs.card]);
    expect(layer<{ compId: string }>(r.refs.c2).compId).toBe(r.refs.card);
    expect(() => editor.must({ type: "layer.add", layerType: "precomp" })).toThrow(/needs the id of the composition to nest/);
  });
});

describe("batches", () => {
  it("a command that names a layer goes to that layer's comp", async () => {
    const other = editor.must({ type: "comp.create", comp: { name: "Card" }, activate: false })[0] as { compId: string };
    const lid = (editor.must({ type: "layer.add", compId: other.compId, layerType: "shape" })[0] as { layerId: string }).layerId;
    await call("batch", { commands: [{ type: "prop.set", layerId: lid, path: "transform.opacity", value: 50 }] });
    expect(layer<ShapeLayer>(lid, 1).transform.opacity.value).toBe(50);
    // Single tools too.
    await call("set_property", { layerId: lid, path: "transform.rotation", value: 15 });
    expect(layer<ShapeLayer>(lid, 1).transform.rotation.value).toBe(15);
    await expect(call("batch", { commands: [{ type: "prop.set", layerId: "nope", path: "transform.opacity", value: 1 }] })).rejects.toThrow(/"nope" is not in any composition/);
  });

  it("refs let one batch build a card with effects and set their values", async () => {
    const r = await call("batch", {
      commands: [
        { type: "layer.add", ref: "plate", layerType: "shape", opts: { size: [400, 120], roundness: 16 } },
        { type: "effect.add", ref: "glow", layerId: "$plate", kind: "glow" },
        { type: "prop.set", layerId: "$plate", path: "effects.$glow.radius", value: 40 },
        { type: "layer.add", ref: "label", layerType: "text", opts: { text: "$5M in Q3", align: "left" } },
        { type: "layer.update", layerId: "$label", patch: { parentId: "$plate" } },
      ],
    });
    const plate = layer<ShapeLayer>(r.refs.plate);
    const glow = plate.effects!.find((e) => e.id === r.refs.glow)!;
    expect(glow.kind === "glow" && glow.radius.value).toBe(40);
    const label = layer<TextLayer>(r.refs.label);
    expect([label.text, label.style.align, label.parentId]).toEqual(["$5M in Q3", "left", plate.id]);
  });

  it("unknown fields and unknown refs are errors, and nothing changes", async () => {
    const before = serializeProject(editor.project);
    await expect(call("batch", { commands: [{ type: "prop.set", layerId: "x", pth: "transform.opacity", value: 1 }] })).rejects.toThrow(/unknown field "pth"/);
    await expect(call("batch", { commands: [{ type: "layer.add", layerType: "null" }, { type: "prop.set", layerId: "$ghost", path: "transform.opacity", value: 1 }] })).rejects.toThrow(/unknown ref "\$ghost"/);
    expect(serializeProject(editor.project)).toBe(before);
  });

  it("dollar signs in text and template values are not refs", async () => {
    const { layerId } = await call("add_layer", { type: "text", text: "$USD" });
    await call("batch", { commands: [{ type: "template.addField", layerId, path: "text", name: "Price" }] });
    await call("fill_template", { values: { Price: "$4.2M" } });
    await call("update_layer", { layerId, patch: { name: "$cost" } });
    expect([layer<TextLayer>(layerId).text, layer<TextLayer>(layerId).name]).toEqual(["$4.2M", "$cost"]);
  });

  it("prepareBatch follows comp.create activation for commands with no layer", () => {
    const p = makeProject();
    const { commands } = prepareBatch(p, [
      { type: "comp.create", ref: "b", name: "B" },
      { type: "layer.add", layerType: "null", ref: "n" },
      { type: "marker.add", t: 1 },
    ]);
    const newComp = (commands[0] as { id: string }).id;
    expect((commands[1] as { compId: string }).compId).toBe(newComp);
    expect((commands[2] as { compId: string }).compId).toBe(newComp);
  });
});

describe("defaults", () => {
  it("a repeater given a rotation keeps its copies on the ring (position starts at 0)", async () => {
    const { layerId } = await call("add_layer", { type: "shape", size: [4, 20] });
    await call("add_shape_operator", { layerId, kind: "repeater", copies: 60, rotation: 6 });
    const rep = layer<ShapeLayer>(layerId).repeater!;
    expect(rep.position.value).toEqual([0, 0]);
    expect(rep.copies.value).toBe(60);
    // A row still gets the 100 px step.
    const row = await call("add_layer", { type: "shape" });
    await call("add_shape_operator", { layerId: row.layerId, kind: "repeater", copies: 4 });
    expect(layer<ShapeLayer>(row.layerId).repeater!.position.value).toEqual([100, 0]);
  });

  it("ellipses start at 12 o'clock and run clockwise; old projects keep their path", () => {
    // Start point at the top, first arc sweeps clockwise (sweep flag 1) to the bottom.
    expect(ellipseToD([0, 0], [200, 100])).toBe("M0 -50A100 50 0 1 1 0 50A100 50 0 1 1 0 -50Z");
    expect(ellipseToD([0, 0], [200, 100], true)).toMatch(/^M-100 0A100 50 0 1 0 100 0/);
    const p = makeProject();
    editor.load(p);
    editor.must({ type: "layer.add", layerType: "shape", opts: { shape: "ellipse" } });
    const v1 = JSON.parse(serializeProject(editor.project));
    v1.version = 1;
    const migrated = parseProject(v1);
    const g = (migrated.compositions[0].layers[0] as ShapeLayer).geometry[0];
    expect(g.kind === "ellipse" && g.legacyPath).toBe(true);
    expect(migrated.version).toBe(2);
    const fresh = (editor.project.compositions[0].layers[0] as ShapeLayer).geometry[0];
    expect(fresh.kind === "ellipse" && fresh.legacyPath).toBeUndefined();
  });

  it("text alignment can be set when the layer is added", async () => {
    const { layerId } = await call("add_layer", { type: "text", text: "Label", align: "right", fontFamily: "Poppins" });
    expect(layer<TextLayer>(layerId).style.align).toBe("right");
  });

  it("a missing font is reported, and falls back to sans-serif rather than serif", async () => {
    const r = await call("add_layer", { type: "text", text: "Hi", fontFamily: "Montserrat" });
    expect(r.warning).toMatch(/"Montserrat" is not installed.*Poppins/);
    expect(fontsAsked).toEqual([["Montserrat"]]);
    expect(withFallback("Montserrat")).toBe("Montserrat, sans-serif");
    expect(withFallback("Inter, Helvetica Neue, Arial, sans-serif")).toBe("Inter, Helvetica Neue, Arial, sans-serif");
  });

  it("get_layer measure returns the drawn size", async () => {
    const { layerId } = await call("add_layer", { type: "text", text: "Hi" });
    const r = await call("get_layer", { layerId, measure: true });
    expect(r.measure.bounds.width).toBe(10);
    expect(r.compId).toBe(comp0().id);
  });
});

describe("project switches and change-set status", () => {
  it("refuses edits after the user opens another project, and can switch back", async () => {
    port.others.set("kpi-dashboard", makeProject("kpi"));
    await call("add_layer", { type: "null" }); // pins fesgas_dms
    editor.keepChangeSet((await call("submit_change_set")).changeSetId); // the user keeps it...
    const mine = editor.project;
    await port.openProject("kpi-dashboard"); // ...and opens another project
    await expect(call("add_layer", { type: "null" })).rejects.toThrow(/now has "kpi-dashboard" open, not "fesgas_dms"/);
    await expect(call("render_frame", { time: 0 })).rejects.toThrow(/kpi-dashboard/);
    const g = await call("get_project");
    expect(g.notice).toMatch(/fesgas_dms/);
    expect(g.projects).toEqual(expect.arrayContaining(["fesgas_dms", "kpi-dashboard"]));
    await call("get_project", { open: "fesgas_dms" });
    expect(editor.project).toBe(mine);
    await call("add_layer", { type: "null" });
    expect(port.projectName).toBe("fesgas_dms");
  });

  it("does not switch projects while a change set waits for review", async () => {
    port.others.set("kpi-dashboard", makeProject("kpi"));
    await call("add_layer", { type: "null" });
    await call("submit_change_set");
    await expect(call("get_project", { open: "kpi-dashboard" })).rejects.toThrow(/waiting for review/);
  });

  it("submit_change_set says when Auto-keep kept the change set at once", async () => {
    await call("add_layer", { type: "null" });
    const pending = await call("submit_change_set");
    expect(pending.status).toBe("pending");
    expect(pending.note).toMatch(/preview/);
    editor.keepChangeSet(pending.changeSetId);
    editor.must({ type: "project.setPermissionMode", mode: "autoKeep" });
    await call("add_layer", { type: "null" });
    const kept = await call("submit_change_set");
    expect(kept.status).toBe("kept");
    expect(kept.note).toMatch(/Auto-keep/);
  });
});
