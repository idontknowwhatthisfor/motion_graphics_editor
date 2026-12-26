/**
 * Exports take raw pixels straight from Chrome instead of a screenshot per
 * frame (src/compiler/capture.ts, scripts/lib/frame-server.ts). They have to
 * show what a screenshot shows, for everything the renderer can draw.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Editor, evaluateComposition, makeComposition, makeProject, type Project } from "../src/core";
import { sceneBox } from "../src/render/bounds";
import { sceneToVNodes } from "../src/render/renderer";
import { pixelsOf } from "../scripts/lib/encoder";
import { CaptureError } from "../scripts/lib/frame-server";
import { exportDirect, launchBrowser, looksLike, openComposition, ROOT, seekAndShoot, serveComposition } from "../scripts/lib/node-export";

const [W, H, FPS] = [480, 270, 10];
let dir: string;
/** One picture made by FFmpeg. */
const pictureOf = ([input, output]: string[][]) => spawnSync("ffmpeg", ["-v", "error", ...input, "-frames:v", "1", ...output, "-"], { maxBuffer: 1 << 24 }).stdout;
const linear = { kind: "linear" as const };

function setup(comps: string[] = [], duration = 1) {
  const size = { width: W, height: H, fps: FPS, duration };
  const ed = new Editor({ ...makeProject("raw"), compositions: [makeComposition({ id: "main", ...size })], activeCompId: "main" });
  for (const id of comps) ed.must({ type: "comp.create", comp: { id, name: id, ...size }, activate: false });
  const add = (layerType: any, opts: any = {}, compId = "main") => (ed.must({ type: "layer.add", layerType, opts, compId })[0] as { layerId: string }).layerId;
  const update = (layerId: string, patch: Record<string, unknown>, compId = "main") => ed.must({ type: "layer.update", compId, layerId, patch });
  const move = (layerId: string, path: string, from: any, to: any, compId = "main", end = 0.5) =>
    ed.must({ type: "prop.setKeyframes", compId, layerId, path, keyframes: [{ t: 0, v: from, ease: linear }, { t: end, v: to, ease: linear }] });
  const effect = (layerId: string, kind: any, compId = "main") => ed.must({ type: "effect.add", compId, layerId, kind });
  /** A curved line, `width` thick, from x0 to x1 at height y. */
  const curve = (compId: string, y: number, width: number, x0 = 60, x1 = 420) => {
    const l = add("shape", { position: [0, 0] }, compId);
    const old = (ed.project.compositions.find((c) => c.id === compId)!.layers.find((x) => x.id === l) as any).geometry[0].id;
    ed.must({ type: "geometry.add", compId, layerId: l, kind: "path", id: "line" });
    ed.must({ type: "geometry.remove", compId, layerId: l, geometryId: old });
    const third = (x1 - x0) / 3;
    ed.must({ type: "prop.set", compId, layerId: l, path: "geometry.line.path", value: { closed: false, points: [{ p: [x0, y], in: [0, 0], out: [third, 1] }, { p: [x1, y], in: [-third, 1], out: [0, 0] }] } });
    update(l, { fill: { enabled: false }, stroke: { enabled: true, paint: { kind: "solid", color: { value: "#ffffff" } } } }, compId);
    ed.must({ type: "prop.set", compId, layerId: l, path: "stroke.width", value: width });
    return l;
  };
  return { ed, add, update, move, effect, curve };
}

describe("raw frames from Chrome", () => {
  let browser: Browser;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "mge-raw-"));
    browser = await launchBrowser(["--disable-frame-rate-limit"]);
  }, 30_000);
  afterAll(async () => {
    await browser?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** Every frame as an export gets it. `script` runs first on the page, to take something away from Chrome. */
  async function raw(project: Project, scale = 1, script = ""): Promise<{ pixels: Buffer; same: boolean }[]> {
    const comp = project.compositions[0];
    const out = mkdtempSync(join(dir, "raw-"));
    const server = await serveComposition(project, dir, out, comp.id, comp.fps);
    if (script) writeFileSync(join(out, "index.html"), readFileSync(join(out, "index.html"), "utf8").replace("<head>", () => `<head><script>${script}</script>`));
    try {
      const out: { pixels: Buffer; same: boolean }[] = [];
      const job = { width: Math.round(comp.width * scale), height: Math.round(comp.height * scale), fps: comp.fps, total: Math.round(comp.duration * comp.fps) };
      for await (const f of server.frames(browser, job)) out.push({ pixels: Buffer.from(f.pixels), same: f.same });
      return out;
    } finally {
      server.close();
    }
  }
  /** The same frames as ordinary screenshots. */
  async function shots(project: Project, frames: number[], scale = 1): Promise<Buffer[]> {
    const comp = project.compositions[0];
    const server = await serveComposition(project, dir, mkdtempSync(join(dir, "shot-")), comp.id, comp.fps);
    const page = await openComposition(browser, server.page, comp.width, comp.height, scale);
    try {
      const out: Buffer[] = [];
      for (const f of frames) out.push(await pixelsOf(await seekAndShoot(page, f / comp.fps)));
      return out;
    } finally {
      await page.context().close();
      server.close();
    }
  }
  /** Share of pixels that are more than `by` levels apart, as they look over black, in percent. */
  function different(a: Buffer, b: Buffer, by = 12): number {
    expect(a.length).toBe(b.length);
    let n = 0;
    for (let i = 0; i < a.length; i += 4) {
      let far = Math.abs(a[i + 3] - b[i + 3]);
      for (let c = 0; c < 3; c++) far = Math.max(far, Math.abs(a[i + c] * a[i + 3] - b[i + c] * b[i + 3]) / 255);
      if (far > by) n++;
    }
    return (n / (a.length / 4)) * 100;
  }

  const scenes: Record<string, (s: ReturnType<typeof setup>) => void> = {
    "shapes, gradients, trims, repeaters and blend modes": ({ ed, add, update, move, curve }) => {
      const sky = add("shape", { shape: "rect", size: [W, 160], position: [W / 2, 80] });
      update(sky, { fill: { paint: { kind: "linear", stops: [{ offset: 0, color: { value: "#0b3d91" } }, { offset: 1, color: { value: "#f7b73388" } }], start: { value: [-W / 2, 0] }, end: { value: [W / 2, 0] } } } });
      const ring = add("shape", { shape: "ellipse", size: [120, 120], position: [110, 170], strokeColor: "#7e57c2", strokeWidth: 14 });
      update(ring, { fill: { enabled: false }, trim: { enabled: true } });
      move(ring, "trim.end", 0, 80);
      const dots = add("shape", { shape: "ellipse", size: [16, 16], position: [240, 200], color: "#ff5722" });
      ed.must({ type: "shape.addOperator", layerId: dots, operator: "repeater", values: { copies: 6, position: [26, -6], rotation: 7 } });
      const glass = add("solid", { color: "#00c853", width: 200, height: 120, position: [330, 120] });
      update(glass, { blendMode: "multiply" });
      move(glass, "transform.rotation", 0, 30);
      curve("main", 220, 9);
      // An SVG file, and a picture that only comes in later.
      writeFileSync(join(dir, "leaf.svg"), `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120"><circle cx="60" cy="60" r="50" fill="#8bc34a" stroke="#1b5e20" stroke-width="8"/></svg>`);
      const late = pictureOf([["-f", "lavfi", "-i", "testsrc=s=90x90"], ["-f", "image2pipe", "-c:v", "png"]]);
      ed.must({ type: "asset.add", asset: { id: "leaf", name: "leaf.svg", kind: "svg", src: "leaf.svg", width: 120, height: 120 } });
      ed.must({ type: "asset.add", asset: { id: "late", name: "late.png", kind: "image", src: `data:image/png;base64,${late.toString("base64")}`, width: 90, height: 90 } });
      move(add("image", { assetId: "leaf", width: 120, height: 120, position: [60, 60] }), "transform.position", [60, 60], [100, 80]);
      add("image", { assetId: "late", width: 90, height: 90, position: [420, 60], inPoint: 0.2 });
    },
    "text with animators, and every effect": ({ ed, add, move, effect, update }) => {
      const title = add("text", { text: "Judul besar", position: [W / 2, 90], fontSize: 54, color: "#ffffff" });
      const { animatorId } = ed.must({ type: "animator.add", layerId: title, reveal: { start: 0, duration: 0.6 } } as never)[0] as { animatorId: string };
      expect(animatorId).toBeTruthy();
      effect(title, "dropShadow");
      const badge = add("shape", { shape: "rect", size: [150, 60], roundness: 14, position: [130, 190], color: "#e91e63" });
      effect(badge, "glow");
      const sun = add("shape", { shape: "ellipse", size: [70, 70], position: [300, 200], color: "#ffeb3b" });
      effect(sun, "blur");
      const block = add("solid", { color: "#3f51b5", width: 90, height: 70, position: [410, 200] });
      effect(block, "gradientOverlay");
      effect(block, "colorCorrect");
      move(block, "transform.position", [380, 200], [420, 180]);
      update(sun, { blendMode: "screen" });
    },
    "masks, crops, mattes and nested comps": ({ ed, add, update, move, effect }) => {
      const inside = add("solid", { color: "#ff9800", width: 300, height: 200, position: [W / 2, H / 2] }, "child");
      update(inside, { crop: {} }, "child");
      move(inside, "crop.left", 0, 180, "child");
      add("text", { text: "nested", position: [W / 2, H / 2], fontSize: 60, color: "#000000" }, "child");
      const nest = add("precomp", { compId: "child", position: [170, 140] });
      ed.must({ type: "prop.set", layerId: nest, path: "transform.scale", value: [70, 70] });
      ed.must({ type: "prop.set", layerId: nest, path: "transform.rotation", value: 12 });
      ed.must({ type: "mask.add", layerId: nest, id: "m", mode: "add", rect: [40, 30, 400, 200] });
      ed.must({ type: "prop.set", layerId: nest, path: "masks.m.feather", value: 30 });
      effect(nest, "dropShadow");
      const hole = add("shape", { shape: "ellipse", size: [110, 110], position: [380, 130], color: "#ffffff" });
      const plate = add("solid", { color: "#009688", width: 170, height: 200, position: [380, 130] });
      update(plate, { matte: { layerId: hole, mode: "alphaInverted" } });
      move(hole, "transform.position", [340, 130], [420, 130]);
    },
    "a tilted comp with lens blur, and one inside it": ({ add, update, move, effect, curve }) => {
      add("solid", { color: "#1b5e4b", width: 1400, height: 900, position: [W / 2, H / 2] }, "child");
      const card = add("shape", { shape: "rect", size: [190, 120], position: [150, 120], color: "#fafafa" }, "child");
      effect(card, "dropShadow", "child");
      add("text", { text: "Kartu", position: [150, 130], fontSize: 40, color: "#333333" }, "child");
      effect(curve("child", 210, 8), "dropShadow", "child");
      add("shape", { shape: "ellipse", size: [90, 90], position: [80, 80], color: "#e53935", strokeColor: "#ffffff", strokeWidth: 10 }, "deep");
      const deep = add("precomp", { compId: "deep", position: [480, 200] }, "child");
      update(deep, { perspective: { tiltY: 35, distance: 700 } }, "child");
      const table = add("precomp", { compId: "child", position: [W / 2, H / 2] });
      update(table, { perspective: { tiltX: 30, distance: 800, dof: { fStop: 4 } } });
      move(table, "perspective.tiltX", 32, 12);
      move(table, "transform.position", [W / 2, H / 2], [W / 2 - 40, H / 2 + 10]);
    },
  };
  for (const [name, make] of Object.entries(scenes))
    it(`look like the page: ${name}`, async () => {
      const s = setup(["child", "deep"]);
      make(s);
      const [frames, seen] = [await raw(s.ed.project), [0, 2, 4, 9]];
      const page = await shots(s.ed.project, seen);
      expect(frames).toHaveLength(10);
      seen.forEach((f, i) => {
        expect(page[i].some((v) => v > 0), `frame ${f} shows something`).toBe(true);
        expect(different(frames[f].pixels, page[i]), `frame ${f}: percent of pixels that differ`).toBeLessThan(0.4);
      });
    }, 60_000);

  it("look like the page at other sizes", async () => {
    const s = setup(["child", "deep"]);
    scenes["a tilted comp with lens blur, and one inside it"](s);
    scenes["masks, crops, mattes and nested comps"](s);
    // Edges may be sharper than on the page, which scales tilted sheets as pictures.
    for (const scale of [0.5, 2]) expect(different((await raw(s.ed.project, scale))[3].pixels, (await shots(s.ed.project, [3], scale))[0], 50), `at ${scale}x`).toBeLessThan(1);
  }, 60_000);

  it("look like the page while a tilted card grows from nothing, with another one on it", async () => {
    const { ed, add, update, move, curve } = setup(["child", "deep"]);
    add("shape", { shape: "rect", size: [260, 170], position: [W / 2, H / 2], roundness: 16, color: "#ffffff" }, "child");
    curve("child", 190, 10, 130, 350);
    ed.must({ type: "prop.set", compId: "child", layerId: ed.project.compositions.find((c) => c.id === "child")!.layers[0].id, path: "stroke.paint.color", value: "#c2185b" });
    add("shape", { shape: "ellipse", size: [200, 200], position: [W / 2, H / 2], color: "#1565c0", strokeColor: "#ffb300", strokeWidth: 20 }, "deep");
    const badge = add("precomp", { compId: "deep", position: [300, 110] }, "child");
    ed.must({ type: "prop.set", compId: "child", layerId: badge, path: "transform.scale", value: [40, 40] });
    update(badge, { perspective: { tiltY: 40, distance: 600 } }, "child");
    const card = add("precomp", { compId: "child", position: [W / 2, H / 2] });
    update(card, { perspective: { tiltX: 40, tiltY: -20, distance: 700 } });
    move(card, "transform.scale", [0, 0], [160, 160], "main", 0.8);
    const [frames, seen] = [await raw(ed.project), [0, 1, 2, 4, 9]];
    const page = await shots(ed.project, seen);
    seen.forEach((f, i) => expect(different(frames[f].pixels, page[i], 50), `frame ${f}: percent of pixels that differ`).toBeLessThan(0.6));
    expect(frames[1].pixels.some((v) => v > 0)).toBe(true);
  }, 60_000);

  it("draw lines on a tilted sheet as thick as the tilt makes them", async () => {
    // Drawn straight through the tilt, Chrome 159 makes curved strokes as thick as when they are not tilted.
    const [y, thick, tilt, distance] = [60, 16, 45, 500];
    const { ed, add, update, curve } = setup(["child"], 0.1);
    curve("child", y, thick);
    update(add("precomp", { compId: "child", position: [W / 2, H / 2] }), { perspective: { tiltX: tilt, distance } });
    const [{ pixels }] = await raw(ed.project);
    const a = (tilt * Math.PI) / 180;
    const onScreen = (v: number) => H / 2 + ((v - H / 2) * Math.cos(a) * distance) / (distance - (v - H / 2) * Math.sin(a));
    const expected = onScreen(y + 0.75 + thick / 2) - onScreen(y + 0.75 - thick / 2); // the curve hangs 0.75 px down in the middle
    let drawn = 0;
    for (let row = 0; row < H; row++) drawn += pixels[(row * W + W / 2) * 4 + 3] / 255;
    expect(expected).toBeLessThan(thick * 0.7);
    expect(Math.abs(drawn - expected), `${drawn.toFixed(2)} px instead of ${expected.toFixed(2)}`).toBeLessThan(0.5);
  }, 30_000);

  it.skipIf(process.platform !== "darwin")("are the same read with WebGPU and without it", async () => {
    const s = setup();
    scenes["text with animators, and every effect"](s); // see-through shadows and glows
    // WebGPU fills up rows of 480 pixels, and those of 960 are just right.
    for (const scale of [1, 2]) {
      const withGpu = await raw(s.ed.project, scale, "delete window.VideoFrame;");
      const without = await raw(s.ed.project, scale, 'Object.defineProperty(navigator, "gpu", { value: undefined });');
      expect(withGpu.map((f) => f.same)).toEqual(without.map((f) => f.same));
      withGpu.forEach(({ pixels }, f) => expect(different(pixels, without[f].pixels, 1), `frame ${f} at ${scale}x`).toBe(0));
    }
  }, 30_000);

  it.skipIf(process.platform !== "darwin")("never come out empty because WebGPU refused something", async () => {
    const { ed, add, move } = setup();
    move(add("solid", { color: "#ff0000", width: 40, height: 40 }), "transform.position", [0, 0], [400, 200]);
    // Without the right to be drawn on, the texture stays empty, and nothing throws. The other way of reading takes over.
    const refuse = "const make = GPUDevice.prototype.createTexture; GPUDevice.prototype.createTexture = function (o) { return make.call(this, { ...o, usage: 3 }); };";
    const [good, frames] = [await raw(ed.project), await raw(ed.project, 1, refuse)];
    frames.forEach(({ pixels }, f) => expect(different(pixels, good[f].pixels, 1), `frame ${f}`).toBe(0));
    await expect(raw(ed.project, 1, `${refuse} delete window.VideoFrame;`)).rejects.toThrow(CaptureError); // it really was the other way
    // Refused halfway, it stops, and the exporter takes screenshots.
    const later = "let n = 0; const copy = GPUQueue.prototype.copyExternalImageToTexture; GPUQueue.prototype.copyExternalImageToTexture = function (from, to, size) { return copy.call(this, from, ++n > 3 ? { ...to, origin: [9999, 0] } : to, size); };";
    await expect(raw(ed.project, 1, later)).rejects.toThrow(CaptureError);
  }, 30_000);

  it("show the right frame of a video layer, with its transparency", async () => {
    // Frame n of the clip is n * 9 bright on the left; its right half is see-through.
    const clip = join(dir, "clip.mov");
    const made = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `color=black:s=${W}x${H}:r=${FPS}:d=2,format=rgba,geq=r='N*9':g='N*9':b='N*9':a='255*lt(X,${W / 2})'`, "-c:v", "png", clip]);
    expect(made.status, String(made.stderr)).toBe(0);
    const { ed, add, update } = setup();
    ed.must({ type: "asset.add", asset: { id: "clip", name: "clip.mov", kind: "video", src: clip, width: W, height: H, duration: 2 } });
    const l = add("video", { assetId: "clip", width: W, height: H, position: [W / 2, H / 2], outPoint: 1 });
    update(l, { mediaOffset: 0.4 });
    const frames = await raw(ed.project);
    const at = (p: Buffer, x: number) => [...p.subarray((100 * W + x) * 4, (100 * W + x) * 4 + 4)];
    frames.forEach(({ pixels }, f) => {
      const grey = (f + 4) * 9;
      expect(at(pixels, 60), `frame ${f}`).toEqual([grey, grey, grey, 255]);
      expect(at(pixels, 400)[3], `frame ${f}, see-through half`).toBe(0);
    });
  }, 30_000);

  it("are sent once while nothing changes, also when it starts moving again", async () => {
    const { ed, add } = setup([], 6);
    const l = add("solid", { color: "#ff0000", width: 40, height: 40, position: [100, 100] });
    ed.must({ type: "prop.setKeyframes", layerId: l, path: "transform.position", keyframes: [{ t: 0, v: [100, 100], ease: linear }, { t: 0.3, v: [130, 100], ease: { kind: "hold" } }, { t: 5, v: [130, 100], ease: linear }, { t: 5.2, v: [150, 100], ease: linear }] });
    const frames = await raw(ed.project);
    expect(frames).toHaveLength(60);
    expect(frames.flatMap((f, i) => (f.same ? [] : [i]))).toEqual([0, 1, 2, 3, 51, 52]);
    const left = (p: Buffer) => p.subarray(100 * W * 4, 101 * W * 4).findIndex((v, i) => i % 4 === 3 && v > 127) >> 2;
    expect([0, 1, 3, 30, 50, 51, 52, 59].map((i) => left(frames[i].pixels))).toEqual([80, 90, 110, 110, 110, 120, 130, 130]);
    // They are not even drawn: the page itself says that nothing changed.
    const server = await serveComposition(ed.project, dir, mkdtempSync(join(dir, "seek-")), "main", FPS);
    const page = await openComposition(browser, server.page, W, H);
    const changed = await page.evaluate((times) => times.map((t) => (window as unknown as { __mgeSeek(t: number): boolean }).__mgeSeek(t)), [0.1, 0.2, 0.3, 0.4, 2, 5, 5.1, 5.2, 5.3, 0.3, 0.3]);
    await page.context().close();
    server.close();
    expect(changed).toEqual([true, true, true, false, false, false, true, true, false, true, false]);
  }, 30_000);

  it("fall back to screenshots when Chrome cannot do it, and say so", async () => {
    const { ed, add, update } = setup(["child"], 0.3);
    add("solid", { color: "#ffffff", width: 30000, height: 30000, position: [W / 2, H / 2] }, "child");
    update(add("precomp", { compId: "child", position: [W / 2, H / 2] }), { perspective: { tiltX: 80, distance: 300 } }); // a floor, up to the horizon
    const [a, b] = [join(dir, "steep"), join(dir, "steep-shots")];
    const r = await exportDirect(ed.project, dir, "main", { format: "png", out: a });
    expect(r.notes?.join()).toMatch(/slower one/);
    expect((await exportDirect(ed.project, dir, "main", { format: "png", out: b, engine: "screenshots" })).notes).toBeUndefined();
    expect(readdirSync(a).sort()).toEqual(["frame_00000.png", "frame_00001.png", "frame_00002.png"]);
    for (const f of readdirSync(a)) expect(readFileSync(join(a, f)).equals(readFileSync(join(b, f)))).toBe(true);
  }, 60_000);

  it("stop at once on a cancel and leave nothing behind", async () => {
    const { ed, add, move } = setup([], 60);
    move(add("solid", { color: "#ff0000", width: 40, height: 40 }), "transform.position", [0, 0], [400, 200], "main", 60);
    const before = readdirSync(join(ROOT, ".cache")).filter((f) => f.startsWith("export-"));
    const stop = new AbortController();
    const out = join(dir, "cancelled.mov");
    await expect(exportDirect(ed.project, dir, "main", { format: "prores4444", out, signal: stop.signal, onProgress: (n) => n === 5 && stop.abort() })).rejects.toThrow("Export cancelled");
    expect(existsSync(out)).toBe(false);
    expect(readdirSync(join(ROOT, ".cache")).filter((f) => f.startsWith("export-") && !before.includes(f))).toEqual([]);
  }, 30_000);

  it("a missing layer or wrong colours do not pass as the same picture", () => {
    const plain = Buffer.alloc(100 * 100 * 4, 200);
    const part = (rows: number, by: number) => plain.map((v, i) => (i < rows * 400 && i % 4 !== 3 ? v + by : v)) as Buffer;
    expect(looksLike(plain, Buffer.from(plain))).toBe(true);
    expect(looksLike(plain, part(100, 6))).toBe(true); // rounding and edges
    expect(looksLike(plain, part(2, 50))).toBe(true);
    expect(looksLike(plain, part(100, 50))).toBe(false);
    expect(looksLike(plain, Buffer.alloc(100 * 100 * 4))).toBe(false);
    expect(looksLike(plain, plain.subarray(400))).toBe(false);
  });
});

describe("tilted sheets", () => {
  const card = (scale = 100, tiltX = 30, size = [300, 160]) => {
    const { ed, add, update } = setup(["child"]);
    add("solid", { color: "#ffffff", width: size[0], height: size[1], position: [W / 2, H / 2] }, "child");
    const l = add("precomp", { compId: "child", position: [W / 2, H / 2] });
    ed.must({ type: "prop.set", layerId: l, path: "transform.scale", value: [scale, scale] });
    update(l, { perspective: { tiltX, distance: 800 } });
    return evaluateComposition(ed.project, ed.project.compositions[0], 0);
  };
  const drawn = (options: any, ...args: Parameters<typeof card>) => JSON.stringify(sceneToVNodes(card(...args), () => 10, options).body);

  it("are laid out as large as a preview shows them, so Chrome does not paint four times the pixels", () => {
    expect(drawn({})).toContain(`"width":${W},"height":${H}`);
    const half = drawn({ shown: 0.5 });
    expect(half).toContain(`viewBox":"0 0 ${W} ${H}"`);
    expect(half).toContain(`"width":${W / 2},"height":${H / 2}`);
    expect(half).toMatch(/perspective\(800px\) rotateX\(30deg\) rotateY\(0deg\) translate\(-240px,-135px\) scale\(2\)/);
    expect(drawn({ shown: 0.25 }, 200)).toContain(`"width":${W / 2},"height":${H / 2}`); // the layer is scaled up twice
    expect(drawn({ shown: 3 })).toContain(`"width":${W},"height":${H}`);
  });

  it("get a canvas of the part an export shows, as fine as it is seen", () => {
    const canvas = (density: number, ...args: Parameters<typeof card>) => /"canvas".*?"width":(\d+),"height":(\d+).*?width:(\d+)px;height:(\d+)px/.exec(drawn({ density }, ...args))!.slice(1).map(Number);
    const near = (n: number) => Math.ceil(n / 64) * 64 + 64;
    // A small card gets a small canvas, at the size of the export.
    const [w, h, cssW, cssH] = canvas(2);
    expect([w, h]).toEqual([2 * cssW, 2 * cssH]);
    expect(cssW).toBeGreaterThanOrEqual(300);
    expect(cssW).toBeLessThanOrEqual(near(300));
    expect(cssH).toBeLessThanOrEqual(near(160));
    // A table that runs out of the frame gets no more than what is in the frame, tilted or small.
    expect(canvas(1, 100, 30, [20000, 20000])[0] * canvas(1, 100, 30, [20000, 20000])[1]).toBeLessThan(5 * W * H);
    expect(canvas(1, 100, 85)[2]).toBeLessThanOrEqual(near(300)); // so steep that the horizon is in the frame, but the card is not that far away
    for (const scale of [50, 10, 2, 0.5]) {
      const [w, h, cssW] = canvas(1, scale);
      expect(cssW).toBeLessThanOrEqual(near(300));
      expect(w).toBeLessThanOrEqual(Math.ceil((near(300) * scale) / 100 + near(300) / 8));
      expect(h).toBeGreaterThan(0);
    }
    expect(drawn({ density: 1 }, 0)).not.toContain("canvas"); // nothing to see
    expect(() => drawn({ density: 1 }, 100, 85, [20000, 20000])).toThrow(/too steeply/);
  });

  it("know how far their content reaches", () => {
    const box = (make: (s: ReturnType<typeof setup>) => void) => {
      const s = setup(["child"]);
      make(s);
      return sceneBox(evaluateComposition(s.ed.project, s.ed.project.compositions[0], 0), (t) => t.length * 50);
    };
    const holds = (b: any, [x0, y0, x1, y1]: number[], slack: number) => {
      expect(b[0] <= x0 && b[1] <= y0 && b[2] >= x1 && b[3] >= y1, `${b} is around ${[x0, y0, x1, y1]}`).toBe(true);
      expect(Math.max(x0 - b[0], y0 - b[1], b[2] - x1, b[3] - y1), `${b} is close around it`).toBeLessThanOrEqual(slack);
    };
    expect(box(() => undefined)).toBeNull();
    holds(box(({ add }) => add("solid", { width: 100, height: 50, position: [200, 100] })), [150, 75, 250, 125], 0);
    holds(box(({ add }) => add("shape", { shape: "ellipse", size: [100, 60], position: [200, 100], strokeColor: "#fff", strokeWidth: 10 })), [145, 65, 255, 135], 50);
    holds(box(({ add }) => add("shape", { shape: "rect", size: [100, 60], roundness: 20, position: [200, 100] })), [150, 70, 250, 130], 21);
    holds(box(({ curve }) => curve("main", 200, 8, 40, 500)), [36, 196, 504, 205], 16);
    holds(box(({ add }) => add("text", { text: "abc\nabcdef", position: [200, 100], fontSize: 40 })), [50, 60, 350, 160], 120);
    holds(box(({ ed, add }) => ed.must({ type: "shape.addOperator", layerId: add("shape", { shape: "rect", size: [20, 20], position: [100, 100] }), operator: "repeater", values: { copies: 4, position: [50, 0] } })), [90, 90, 260, 110], 0);
    holds(box(({ add, effect }) => effect(add("solid", { width: 100, height: 50, position: [200, 100] }), "dropShadow")), [150, 75, 250, 125], 80);
    // A nested comp is cut off at its frame, but not a tilted one.
    const nested = (tilt: boolean) => box(({ add, update }) => {
      add("solid", { width: 5000, height: 200, position: [W / 2, H / 2] }, "child");
      const l = add("precomp", { compId: "child", position: [W / 2, H / 2] });
      if (tilt) update(l, { perspective: { tiltX: 45, distance: 800 } });
    })!;
    holds(nested(false), [0, 0, W, H], 0);
    expect(nested(true)[2] - nested(true)[0]).toBeGreaterThan(5000);
  });
});
