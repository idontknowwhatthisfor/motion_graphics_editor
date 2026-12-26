/**
 * A layer's effects only work on the area around it (renderer.ts, effectArea).
 * Too small an area cuts something off, so every frame here is drawn a second
 * time with the area three times the comp in size, and both have to look the
 * same. Several frames share one page, as in the preview.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Editor, evaluateComposition, makeComposition, makeProject, type Project, type TextLayer } from "../src/core";
import { sceneToVNodes } from "../src/render/renderer";
import { pixelsOf } from "../scripts/lib/encoder";
import { launchBrowser, openComposition, seekAndShoot, serveComposition } from "../scripts/lib/node-export";

const [W, H, FPS] = [640, 360, 10];
const linear = { kind: "linear" as const };

function setup() {
  const size = { width: W, height: H, fps: FPS, duration: 1 };
  const ed = new Editor({ ...makeProject("area"), compositions: [makeComposition({ id: "main", ...size })], activeCompId: "main" });
  ed.must({ type: "comp.create", comp: { id: "child", name: "child", ...size }, activate: false });
  const add = (layerType: any, opts: any = {}, compId = "main") => (ed.must({ type: "layer.add", layerType, opts, compId })[0] as { layerId: string }).layerId;
  const set = (layerId: string, path: string, value: any, compId = "main") => ed.must({ type: "prop.set", compId, layerId, path, value });
  const update = (layerId: string, patch: Record<string, unknown>, compId = "main") => ed.must({ type: "layer.update", compId, layerId, patch });
  const move = (layerId: string, path: string, from: any, to: any, compId = "main") =>
    ed.must({ type: "prop.setKeyframes", compId, layerId, path, keyframes: [{ t: 0, v: from, ease: linear }, { t: 0.9, v: to, ease: linear }] });
  const effect = (layerId: string, kind: "blur" | "glow" | "dropShadow" | "colorCorrect", values: Record<string, number | string> = {}, compId = "main") => {
    const { effectId } = ed.must({ type: "effect.add", compId, layerId, kind })[0] as { effectId: string };
    for (const [k, v] of Object.entries(values)) set(layerId, `effects.${effectId}.${k}`, v, compId);
  };
  /** A hard shadow in another colour, right behind the layer: it shows every pixel that is missing. */
  const outline = (layerId: string, compId = "main") => effect(layerId, "dropShadow", { color: "#ff0000", opacity: 100, distance: 3, softness: 0 }, compId);
  const path = (points: [number, number][], opts: any = {}, compId = "main") => {
    const l = add("shape", opts, compId);
    const old = (ed.project.compositions.find((c) => c.id === compId)!.layers.find((x) => x.id === l) as any).geometry[0].id;
    ed.must({ type: "geometry.add", compId, layerId: l, kind: "path", id: "line" });
    ed.must({ type: "geometry.remove", compId, layerId: l, geometryId: old });
    set(l, "geometry.line.path", { closed: true, points: points.map((p) => ({ p, in: [0, 0], out: [0, 0] })) }, compId);
    return l;
  };
  return { ed, add, set, update, move, effect, outline, path };
}
type Setup = ReturnType<typeof setup>;

const scenes: Record<string, (s: Setup) => void> = {
  "shapes with thick, sharp strokes, turned and scaled": ({ ed, add, set, update, move, effect, outline, path }) => {
    // Just blunt enough to keep its corners: they reach 3.5 times half the stroke's width.
    const spike = path([[0, -60], [30, 40], [-30, 40]], { position: [110, 130], color: "#ffffff", strokeColor: "#1e88e5", strokeWidth: 24 });
    update(spike, { stroke: { lineJoin: "miter" } });
    outline(spike);
    move(spike, "transform.rotation", 0, 200);
    const box = add("shape", { shape: "rect", size: [120, 50], roundness: 18, position: [330, 90], color: "#ffb300", strokeColor: "#ffffff", strokeWidth: 10 });
    effect(box, "glow", { radius: 40, intensity: 200 });
    effect(box, "dropShadow", { distance: 50, angle: 200, softness: 30, opacity: 100, color: "#00e676" });
    move(box, "transform.scale", [40, 40], [140, -90]);
    const ring = add("shape", { shape: "ellipse", size: [16, 16], position: [470, 260], color: "#e91e63" });
    ed.must({ type: "shape.addOperator", layerId: ring, operator: "repeater", values: { copies: 7, position: [18, -9], rotation: 20 } });
    outline(ring);
    const soft = add("solid", { color: "#ffffff", width: 60, height: 40, position: [90, 300] });
    effect(soft, "blur", { amount: 50 });
    // Moved by a parent, whose turn and size count too.
    const holder = add("null", { position: [320, 280] });
    move(holder, "transform.rotation", 0, 90);
    set(holder, "transform.scale", [150, 60]);
    const held = add("solid", { color: "#7e57c2", width: 90, height: 30, position: [60, 0] });
    update(held, { parentId: holder });
    outline(held);
  },
  "text in a font with long swashes, and spaced letters": ({ add, set, update, outline }) => {
    // Zapfino comes with macOS; elsewhere these are ordinary letters.
    const font = { fontFamily: "Zapfino", fontSize: 44, color: "#ffffff" };
    outline(add("text", { ...font, text: "f fjord f", position: [200, 110] }));
    outline(add("text", { ...font, text: "Qf\ngÅ", position: [460, 90], align: "left", fontSize: 30 }));
    const wide = add("text", { ...font, text: "jaf", position: [600, 250], align: "right" });
    set(wide, "style.tracking", 40);
    outline(wide);
    const tight = add("text", { text: "MMMMMM", position: [40, 330], align: "left", fontSize: 40, color: "#ffee58" });
    set(tight, "style.tracking", -70); // so tight that it runs to the left
    outline(tight);
    const thick = add("text", { text: "WAM", position: [250, 300], fontSize: 60, color: "#000000" });
    update(thick, { style: { stroke: { color: { value: "#ffffff" }, width: { value: 14 } } } });
    outline(thick);
  },
  "characters that fly, turn and grow": ({ ed, add, set, update, outline }) => {
    const animated = (text: string, opts: any, props: Record<string, any>) => {
      const l = add("text", { text, color: "#ffffff", ...opts });
      ed.must({ type: "animator.add", layerId: l, reveal: { start: 0, duration: 0.9 } });
      const layer = ed.project.compositions[0].layers.find((x) => x.id === l) as TextLayer;
      update(l, { animators: layer.animators.map((a) => ({ ...a, props: Object.fromEntries(Object.entries(props).map(([k, value]) => [k, { value }])) })) });
      outline(l);
      return l;
    };
    const flying = { position: [-70, -40], scale: [220, 180], rotation: 170, opacity: 60, blur: 6 };
    set(animated("f...j", { position: [W / 2, 120], fontSize: 46, fontFamily: "Zapfino", align: "left" }, flying), "style.tracking", 12);
    set(animated("Judul", { position: [W / 2, 300], fontSize: 46, align: "right" }, flying), "style.tracking", 12);
    // Dots turn around a point far above them.
    animated("...", { position: [110, 250], fontSize: 90 }, { rotation: 180, scale: [200, 200] });
    animated("ll", { position: [520, 270], fontSize: 70 }, { scale: [100, 260] });
  },
  "nested comps, flat and tilted, with more in them than their frame": ({ add, set, update, move, effect, outline }) => {
    const sheet = add("solid", { color: "#1b5e4b", width: 900, height: 300, position: [W / 2, H / 2] }, "child");
    effect(sheet, "dropShadow", { distance: 30, softness: 20, opacity: 100, color: "#ffffff" }, "child");
    outline(add("text", { text: "fj", position: [120, 120], fontSize: 60, fontFamily: "Zapfino", color: "#ffffff" }, "child"), "child");
    const badge = add("shape", { shape: "ellipse", size: [70, 70], position: [560, 300], color: "#e53935" }, "child");
    effect(badge, "glow", { radius: 30 }, "child");
    const flat = add("precomp", { compId: "child", position: [140, 90] });
    set(flat, "transform.scale", [30, 30]);
    move(flat, "transform.rotation", 0, 70);
    outline(flat);
    const tilted = add("precomp", { compId: "child", position: [400, 220] });
    set(tilted, "transform.scale", [55, 55]);
    update(tilted, { perspective: { tiltX: 35, tiltY: -20, distance: 900, dof: { fStop: 6 } } });
    move(tilted, "perspective.tiltY", -30, 30);
    outline(tilted);
    const tiny = add("precomp", { compId: "child", position: [600, 40] });
    set(tiny, "transform.scale", [4, 4]);
    outline(tiny);
  },
  "layers that come in from outside, and one whose shadow is all there is to see": ({ add, set, move, effect, outline }) => {
    const card = add("solid", { color: "#ffffff", width: 140, height: 90, position: [0, 0] });
    move(card, "transform.position", [-200, 80], [300, 200]);
    outline(card);
    const sign = add("text", { text: "Masuk", position: [0, 0], fontSize: 70, color: "#ffeb3b" });
    move(sign, "transform.position", [W + 300, 60], [W - 60, 120]);
    effect(sign, "glow", { radius: 24 });
    const above = add("solid", { color: "#ffffff", width: 100, height: 100, position: [200, -90] });
    effect(above, "dropShadow", { distance: 180, angle: 90, softness: 24, opacity: 100, color: "#29b6f6" });
    const far = add("solid", { color: "#ffffff", width: 50, height: 50, position: [9000, 9000] });
    outline(far);
    const picture = add("solid", { color: "#8d6e63", width: 200, height: 120, position: [450, 300] });
    set(picture, "transform.rotation", 33);
    effect(picture, "colorCorrect", { brightness: 40, contrast: 30, saturation: -40, hue: 60 });
  },
};

describe.concurrent("the area effects work on", () => {
  let dir: string;
  let browser: Browser;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "mge-area-"));
    browser = await launchBrowser();
  }, 30_000);
  afterAll(async () => {
    await browser?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function onPage(project: Project, fn: (page: Page) => Promise<void>, scale = 1) {
    const server = await serveComposition(project, dir, mkdtempSync(join(dir, "comp-")), "main", FPS);
    const page = await openComposition(browser, server.page, W, H, scale);
    try {
      await fn(page);
    } finally {
      await page.context().close();
      server.close();
    }
  }
  /** The areas on the page, left, top, width and height; and, asked to, make them as large as they used to be. */
  const areas = (page: Page, wide: boolean) =>
    page.evaluate(
      ({ wide, W, H }) =>
        Array.from(document.querySelectorAll('filter[id^="fx_"]'), (f) => {
          const at = ["x", "y", "width", "height"];
          const now = at.map((k) => Number(f.getAttribute(k)));
          if (wide) at.forEach((k, i) => f.setAttribute(k, String([-W, -H, 3 * W, 3 * H][i])));
          return now;
        }),
      { wide, W, H },
    );
  /** The most levels a pixel differs by, as it looks over black, and how many pixels differ by more than 4. */
  function apart(a: Buffer, b: Buffer) {
    let [most, count] = [0, 0];
    for (let i = 0; i < a.length; i += 4) {
      let far = Math.abs(a[i + 3] - b[i + 3]);
      for (let c = 0; c < 3; c++) far = Math.max(far, Math.abs(a[i + c] * a[i + 3] - b[i + c] * b[i + 3]) / 255);
      most = Math.max(most, far);
      if (far > 4) count++;
    }
    return { most, count };
  }

  for (const [name, make] of Object.entries(scenes))
    for (const scale of [1, 0.25])
      it(`cuts nothing off: ${name}${scale === 1 ? "" : ", shown small"}`, async () => {
        const s = setup();
        make(s);
        await onPage(
          s.ed.project,
          async (page) => {
            for (const f of [0, 3, 6, 9]) {
              const fitted = await pixelsOf(await seekAndShoot(page, f / FPS));
              const before = await areas(page, true);
              const wide = await pixelsOf(await page.locator("#root").screenshot({ omitBackground: true, type: "png" }));
              expect(fitted.some((v) => v > 0), `frame ${f} shows something`).toBe(true);
              expect(before.length).toBeGreaterThan(1);
              // Two correct pictures of a tilted sheet can be up to 6 levels apart in 4 pixels, measured.
              // Anything cut off changes a hundred or more, by up to 255.
              const { most, count } = apart(fitted, wide);
              expect(most, `frame ${f}: levels of difference, in ${count} pixels`).toBeLessThan(16);
              expect(count, `frame ${f}: pixels that differ`).toBeLessThan(20);
              // Put them back, or the next frame only gets those that change.
              await page.evaluate((was) => document.querySelectorAll('filter[id^="fx_"]').forEach((el, i) => ["x", "y", "width", "height"].forEach((k, j) => el.setAttribute(k, String(was[i][j])))), before);
            }
          },
          scale,
        );
      }, 30_000);

  it("is close around the layer, also around the real ink of a text", async () => {
    const { ed, add, outline } = setup();
    outline(add("text", { text: "?", position: [W / 2, H / 2], fontSize: 100, fontFamily: "Helvetica Neue" }));
    await onPage(ed.project, async (page) => {
      const [[, , width, height]] = await areas(page, false);
      expect(width).toBeGreaterThan(40);
      expect(width).toBeLessThan(85);
      expect(height).toBeGreaterThan(70);
      expect(height).toBeLessThan(110);
    });
  }, 30_000);

  it("follows the layer, and ends one comp's size outside the frame", () => {
    const { ed, add, move, effect } = setup();
    const l = add("solid", { width: 100, height: 50, position: [0, 0] });
    move(l, "transform.position", [100, 100], [100 + 9 * W, 100]);
    effect(l, "dropShadow", { distance: 10, angle: 0, softness: 20 });
    const area = (frame: number) => {
      const { attrs } = sceneToVNodes(evaluateComposition(ed.project, ed.project.compositions[0], frame / FPS), () => 10).defs.find((d) => d.key.startsWith("fx_"))!;
      return [attrs.x, attrs.y, attrs.width, attrs.height];
    };
    // 100 x 50 with 2 x 20 + 10 for the shadow and 8 to spare on every side.
    expect(area(0)).toEqual([100 - 50 - 58, 100 - 25 - 58, 216, 166]);
    expect(area(1)).toEqual([W + 100 - 50 - 58, 17, 216, 166]);
    expect(area(2)).toEqual([2 * W - 8, 17, 8, 166]);
    expect(area(5)).toEqual([2 * W, 17, 0, 166]); // nothing to draw
  });
});
