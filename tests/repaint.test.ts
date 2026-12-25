/**
 * Chrome repaints what a mask covers when that mask changes, but not when a
 * mask INSIDE that mask changes: an animated crop kept showing its first value.
 * These tests draw several frames on one page, as the preview does, and on the
 * canvas an export uses, and measure the pictures.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import type { Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Editor, evaluateComposition, makeComposition, makeProject, rectPath, type AnimValue, type Project } from "../src/core";
import { compileToHyperFrames } from "../src/compiler/hyperframes";
import { sceneToVNodes } from "../src/render/renderer";
import type { VNode } from "../src/render/vdom";
import { FrameServer } from "../scripts/lib/frame-server";
import { launchBrowser, openComposition, ROOT, seekAndShoot } from "../scripts/lib/node-export";

const [W, H, FPS] = [320, 640, 24];
const at = (frame: number) => frame / FPS;
const FRAMES = [2, 5, 9, 4]; // one page: forward, then back again
/** What every test animates: 100 px are visible at frame 0 and 50 more on each frame, up to frame 10. */
const visible = (frame: number) => 100 + 50 * frame;

function setup() {
  const size = { width: W, height: H, fps: FPS, duration: 1 };
  const ed = new Editor({ ...makeProject("repaint"), compositions: [makeComposition({ id: "main", ...size })], activeCompId: "main" });
  const main = "main";
  ed.must({ type: "comp.create", comp: { id: "child", name: "Child", ...size }, activate: false });
  const add = (layerType: any, opts: any = {}, compId = main) => (ed.must({ type: "layer.add", layerType, opts, compId })[0] as { layerId: string }).layerId;
  const update = (layerId: string, patch: Record<string, unknown>, compId = main) => ed.must({ type: "layer.update", compId, layerId, patch });
  const animate = (layerId: string, path: string, from: AnimValue, to: AnimValue, compId = main) =>
    ed.must({ type: "prop.setKeyframes", compId, layerId, path, keyframes: [{ t: 0, v: from, ease: { kind: "linear" } }, { t: at(10), v: to, ease: { kind: "linear" } }] });
  return {
    ed,
    main,
    add,
    update,
    animate,
    /** A white 200 x 600 sheet; its top edge is at y = 20. */
    sheet: (compId = main) => add("solid", { color: "#ffffff", width: 200, height: 600, position: [160, 320] }, compId),
    crop: (layerId: string, compId = main) => {
      update(layerId, { crop: {} }, compId);
      animate(layerId, "crop.bottom", 500, 0, compId);
    },
    mask: (layerId: string, id: string, mode: "add" | "intersect", rect: [number, number, number, number]) => ed.must({ type: "mask.add", compId: main, layerId, id, mode, rect }),
    childComp: () => add("precomp", { compId: "child", position: [160, 320] }),
  };
}
type Setup = ReturnType<typeof setup>;

describe.concurrent("repainting masks inside masks", () => {
  let dir: string;
  let browser: Browser;
  let runtimeJs: string;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "mge-repaint-"));
    // Bundled here instead of read from runtime.generated.js, so this always tests the current source.
    const r = await build({ entryPoints: [join(ROOT, "src/compiler/runtime-entry.ts")], bundle: true, format: "iife", globalName: "MGE", target: "chrome110", write: false });
    runtimeJs = r.outputFiles[0].text;
    browser = await launchBrowser();
  }, 30_000);
  afterAll(async () => {
    await browser?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** FRAMES as RGBA pictures: drawn one after another on one page, and then the same frames of an export. */
  async function draw(project: Project): Promise<Buffer[]> {
    const out = mkdtempSync(join(dir, "comp-"));
    copyFileSync(createRequire(import.meta.url).resolve("gsap/dist/gsap.min.js"), join(out, "gsap.min.js"));
    writeFileSync(join(out, "index.html"), compileToHyperFrames(project, { compId: project.compositions[0].id, runtimeJs, gsapSrc: "gsap.min.js" }).html);
    const page = await openComposition(browser, out, W, H);
    try {
      const pics: Buffer[] = [];
      for (const f of FRAMES) {
        const png = await seekAndShoot(page, at(f));
        const r = spawnSync("ffmpeg", ["-v", "error", "-f", "image2pipe", "-c:v", "png", "-i", "-", "-f", "rawvideo", "-pix_fmt", "rgba", "-"], { input: png, maxBuffer: 1 << 26 });
        expect(r.stdout.length, String(r.stderr)).toBe(W * H * 4);
        pics.push(r.stdout);
      }
      const server = await FrameServer.start(out);
      try {
        const exported: Buffer[] = [];
        for await (const { pixels } of server.frames(browser, { width: W, height: H, fps: FPS, total: Math.max(...FRAMES) + 1 })) exported.push(Buffer.from(pixels));
        return [...pics, ...FRAMES.map((f) => exported[f])];
      } finally {
        server.close();
      }
    } finally {
      await page.context().close();
    }
  }
  const DRAWN = [...FRAMES, ...FRAMES];
  const alphaAt = (pic: Buffer, x: number, y: number) => pic[(y * W + x) * 4 + 3];
  /** Top and bottom edge of what is visible in the middle column. */
  const span = (pic: Buffer): [number, number] => {
    const rows = [...Array(H).keys()].filter((y) => alphaAt(pic, W / 2, y) > 127);
    expect(rows.length).toBe(rows.length ? rows.at(-1)! - rows[0] + 1 : 0); // in one piece
    return [rows[0] ?? 0, rows.length ? rows.at(-1)! + 1 : 0];
  };

  it("an animated crop on a moving image is drawn as evaluated on every frame", async () => {
    const { ed, add, animate, crop } = setup();
    const png = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=red:s=200x600", "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "-"]).stdout;
    ed.must({ type: "asset.add", asset: { id: "pic", name: "pic.png", kind: "image", src: `data:image/png;base64,${png.toString("base64")}`, width: 200, height: 600 } });
    const pic = add("image", { assetId: "pic", width: 200, height: 600, position: [160, 320] });
    crop(pic);
    animate(pic, "transform.position", [120, 320], [200, 330]);
    const spans = (await draw(ed.project)).map(span);
    DRAWN.forEach((f, i) => {
      const L = evaluateComposition(ed.project, ed.project.compositions[0], at(f)).layers[0];
      const ys = [...L.masks[0].d.matchAll(/[ML]\S+ (\S+?)(?=[LZ])/g)].map((m) => Number(m[1]));
      const top = L.matrix[5];
      const bottom = top + Math.max(...ys);
      expect(bottom).toBeCloseTo(20 + f + visible(f), 3);
      expect(Math.abs(spans[i][1] - bottom), `frame ${f}: drawn down to ${spans[i][1]}, evaluated ${bottom}`).toBeLessThanOrEqual(1);
      expect(Math.abs(spans[i][0] - top)).toBeLessThanOrEqual(1);
    });
  }, 30_000);

  const cases: Record<string, (s: Setup) => void> = {
    "a crop driven by an expression": ({ ed, sheet, update }) => {
      const l = sheet();
      update(l, { crop: {} });
      ed.must({ type: "prop.setExpression", layerId: l, path: "crop.bottom", expression: "500 - 50 * frame" });
    },
    "a user's intersect mask": ({ sheet, mask, animate }) => {
      const l = sheet();
      mask(l, "m1", "add", [20, 0, 160, 600]);
      mask(l, "m2", "intersect", [0, 0, 200, 100]);
      animate(l, "masks.m2.path", rectPath(0, 0, 200, 100), rectPath(0, 0, 200, 600));
    },
    "the first of two intersect masks": ({ sheet, mask, animate }) => {
      const l = sheet();
      mask(l, "m1", "intersect", [0, 0, 200, 100]);
      mask(l, "m2", "intersect", [20, 0, 160, 600]);
      animate(l, "masks.m1.path", rectPath(0, 0, 200, 100), rectPath(0, 0, 200, 600));
    },
    "a shape intersected with two others": ({ ed, add, update, animate }) => {
      const l = add("shape", { shape: "rect", size: [200, 600], position: [160, 320] });
      for (const id of ["cut", "still"]) ed.must({ type: "geometry.add", layerId: l, kind: "rect", id, size: [180, 600] });
      update(l, { combine: "intersect" });
      animate(l, "geometry.cut.position", [0, -500], [0, 0]);
    },
    "a cropped track matte": ({ sheet, crop, update }) => {
      const src = sheet();
      crop(src);
      update(sheet(), { matte: { layerId: src, mode: "alpha" } });
    },
    "a comp with a cropped layer as track matte": ({ sheet, crop, update, childComp }) => {
      crop(sheet("child"), "child");
      const src = childComp();
      update(sheet(), { matte: { layerId: src, mode: "luma" } });
    },
    "a gradient overlay on a comp with a cropped layer": ({ ed, sheet, crop, childComp }) => {
      crop(sheet("child"), "child");
      ed.must({ type: "effect.add", layerId: childComp(), kind: "gradientOverlay" });
    },
    "a cropped layer inside a cropped comp": ({ ed, sheet, crop, childComp, update }) => {
      crop(sheet("child"), "child");
      const c = childComp();
      update(c, { crop: {} });
      ed.must({ type: "prop.set", layerId: c, path: "crop.left", value: 100 });
    },
    "a cropped layer inside a 3D-tilted comp": ({ sheet, crop, childComp, update }) => {
      crop(sheet("child"), "child");
      update(childComp(), { perspective: { tiltX: 0, tiltY: 0 } });
    },
  };
  for (const [name, make] of Object.entries(cases))
    it(`redraws ${name}`, async () => {
      const s = setup();
      make(s);
      const spans = (await draw(s.ed.project)).map(span);
      expect(spans).toEqual(DRAWN.map((f) => [20, 20 + visible(f)]));
    }, 30_000);

  it("redraws an intersect mask whose opacity and feather are animated", async () => {
    const { ed, sheet, mask, animate } = setup();
    const l = sheet();
    mask(l, "m1", "add", [0, 0, 200, 600]);
    mask(l, "m2", "intersect", [-300, -300, 800, 600]); // only its lower edge, at y = 320, crosses the sheet
    animate(l, "masks.m2.opacity", 0, 100);
    animate(l, "masks.m2.feather", 0, 100);
    const pics = await draw(ed.project);
    DRAWN.forEach((f, i) => {
      const full = 25.5 * f;
      expect(Math.abs(alphaAt(pics[i], 160, 170) - full), `frame ${f}: opacity`).toBeLessThanOrEqual(3);
      const soft = [...Array(H).keys()].filter((y) => y > 170 && alphaAt(pics[i], 160, y) > full * 0.1 && alphaAt(pics[i], 160, y) < full * 0.9);
      expect(Math.abs(soft.length - 12.8 * f), `frame ${f}: soft edge of ${soft.length} px`).toBeLessThanOrEqual(6); // 10–90% of a Gaussian with sigma = feather / 2
    });
  }, 30_000);
});

describe("ids of masks inside masks", () => {
  const refs = (nodes: VNode[]): string[] =>
    nodes.flatMap((n) => [...Object.values(n.attrs).flatMap((v) => (typeof v === "string" && v.startsWith("url(#") ? [v.slice(5, -1)] : [])), ...refs(n.children ?? [])]);

  it("change with anything they contain, all the way up, and only then", () => {
    const { ed, sheet, crop, childComp, update } = setup();
    crop(sheet("child"), "child");
    const src = childComp();
    update(sheet(), { matte: { layerId: src, mode: "alpha" } });
    const draw = (f: number) => sceneToVNodes(evaluateComposition(ed.project, ed.project.compositions[0], at(f)), () => 10);
    const matte = (f: number) => draw(f).body[0].attrs.mask;
    expect(matte(2)).not.toBe(matte(5)); // the crop is two masks further in
    expect(matte(2)).toBe(matte(2));
    expect(matte(10)).toBe(matte(12)); // the animation is over
    for (const f of [2, 5, 10]) {
      const { defs, body } = draw(f);
      const ids = defs.map((d) => d.attrs.id);
      expect(refs([...defs, ...body]).filter((r) => !ids.includes(r))).toEqual([]); // nothing points nowhere
      expect(new Set(ids).size).toBe(ids.length);
    }
  });
});
