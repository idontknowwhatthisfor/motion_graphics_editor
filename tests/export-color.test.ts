/**
 * Exported video has to show the colours the browser drew. FFmpeg converts RGB
 * with the old BT.601 numbers unless told otherwise, and untagged HD video is
 * read as Rec.709 (also by DaVinci Resolve): flat colours moved by up to 40
 * levels. These tests read the files as a player does, with Rec.709.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Editor, makeComposition, makeProject } from "../src/core";
import { exportDirect, extractStills, ffmpegArgs, muxArgs, type ExportFormat } from "../scripts/lib/node-export";

const MAX = { maxBuffer: 1 << 28 };
const ffmpeg = (args: string[], input?: Buffer) => {
  const r = spawnSync("ffmpeg", ["-v", "error", "-y", ...args], { input, ...MAX });
  expect(r.status, String(r.stderr)).toBe(0);
  return r.stdout;
};
const png = (rgba: Buffer, w: number, h: number, fmt = "rgba") =>
  ffmpeg(["-f", "rawvideo", "-pix_fmt", "rgba", "-s", `${w}x${h}`, "-i", "-", "-vf", `format=${fmt}`, "-f", "image2pipe", "-c:v", "png", "-"], rgba);
const picture = (w: number, h: number, at: (x: number, y: number) => number[]) =>
  Buffer.from(Array.from({ length: w * h }, (_, i) => at(i % w, Math.floor(i / w))).flat());
/** RGB of every frame, read with Rec.709 numbers. */
const colours = (file: string) => ffmpeg(["-i", file, "-vf", "scale=in_color_matrix=bt709:in_range=tv:out_range=pc:flags=accurate_rnd+full_chroma_int,format=gbrp,format=rgb24", "-f", "rawvideo", "-"]);
/** Alpha of every frame (WebM needs libvpx to read it). */
const alpha = (file: string) => ffmpeg([...(file.endsWith(".webm") ? ["-c:v", "libvpx-vp9"] : []), "-i", file, "-vf", "alphaextract,format=gray", "-f", "rawvideo", "-"]);
const tags = (file: string) => {
  const r = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=color_space,color_transfer,color_primaries,color_range", "-of", "json", file], { encoding: "utf8" });
  return JSON.parse(r.stdout).streams[0];
};
const REC709 = { color_space: "bt709", color_transfer: "bt709", color_primaries: "bt709", color_range: "tv" };

const COLOURS = ["ff0000", "00ff00", "0000ff", "ffff00", "00ffff", "ff00ff", "ffffff", "000000", "808080", "c0392b", "f5c542", "1f6f5c", "87b9e0", "f3e9d2", "5b2a86", "202020"].map((c) => [0, 2, 4].map((i) => parseInt(c.slice(i, i + 2), 16)));
const CELL = 32;
const [W, H] = [CELL * 8, CELL * 2];
const patches = (a: number) => picture(W, H, (x, y) => [...COLOURS[Math.floor(y / CELL) * 8 + Math.floor(x / CELL)], a]);
const middle = (k: number) => ((Math.floor(k / 8) * CELL + CELL / 2) * W + (k % 8) * CELL + CELL / 2);

/** How far 8-bit colours may move: ProRes 4444 has 10 bits per channel, the other two have 8 and compress harder. */
const FORMATS: [ExportFormat, string, number][] = [["prores4444", "mov", 1], ["mp4", "mp4", 3], ["webm", "webm", 3]];

describe("colours of exported video", () => {
  let dir: string;
  beforeAll(() => void (dir = mkdtempSync(join(tmpdir(), "mge-color-"))));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  for (const [format, ext, near] of FORMATS) {
    it(`${format}: flat colours stay what they were, and the file says it is Rec.709`, () => {
      const out = join(dir, `flat.${ext}`);
      // Chrome writes opaque frames as RGB and see-through ones as RGBA, so the kinds alternate.
      const [solid, half] = [png(patches(255), W, H, "rgb24"), png(patches(128), W, H)];
      const frames = format === "mp4" ? [solid, solid, solid] : [solid, half, solid, half];
      ffmpeg(ffmpegArgs(format, 24, out), Buffer.concat(frames));
      expect(tags(out)).toEqual(REC709);
      const rgb = colours(out);
      expect(rgb.length).toBe(W * H * 3 * frames.length);
      frames.forEach((_, f) =>
        COLOURS.forEach((c, k) => {
          const i = (f * W * H + middle(k)) * 3;
          const got = [...rgb.subarray(i, i + 3)];
          expect(Math.max(...got.map((v, q) => Math.abs(v - c[q]))), `frame ${f}: ${c} came out as ${got}`).toBeLessThanOrEqual(near);
        }),
      );
      if (format === "mp4") return;
      const a = alpha(out);
      frames.forEach((p, f) => COLOURS.forEach((_, k) => expect(Math.abs(a[f * W * H + middle(k)] - (p === half ? 128 : 255)), `frame ${f}: alpha`).toBeLessThanOrEqual(format === "webm" ? 1 : 0)));
    });

    it(`${format}: adding sound keeps the colour information`, () => {
      const [video, sound, out] = [join(dir, `v.${ext}`), join(dir, "tone.wav"), join(dir, `mixed.${ext}`)];
      ffmpeg(ffmpegArgs(format, 24, video), Buffer.concat(Array(24).fill(png(patches(255), W, H))));
      ffmpeg(["-f", "lavfi", "-i", "sine=frequency=440:duration=1", sound]);
      ffmpeg(muxArgs(video, [{ file: sound, start: 0, offset: 0, duration: 1, volume: 1 }], 1, format, out).slice(3)); // without its own "-v error -y"
      expect(tags(out)).toEqual(REC709);
    });
  }

  it("ProRes keeps every alpha value", () => {
    const out = join(dir, "alpha.mov");
    const ramp = png(picture(1024, 32, (x) => [200, 120, 40, x >> 2]), 1024, 32);
    ffmpeg(ffmpegArgs("prores4444", 24, out), Buffer.concat([ramp, ramp]));
    const a = alpha(out);
    expect(Array.from({ length: 256 }, (_, v) => a[16 * 1024 + v * 4 + 2])).toEqual([...Array(256).keys()]);
  });

  it("a clip marked Rec.709, such as one of these exports, keeps its colours as a video layer", async () => {
    const clip = join(dir, "clip.mov");
    ffmpeg(ffmpegArgs("prores4444", 24, clip), Buffer.concat(Array(3).fill(png(patches(255), W, H, "rgb24"))));
    const asset = { id: `test_${process.pid}`, name: "clip.mov", kind: "video" as const, src: clip, width: W, height: H };
    const ed = new Editor({ ...makeProject("clip"), assets: [asset], compositions: [makeComposition({ id: "main", width: W, height: H, fps: 24, duration: 2 / 24 })], activeCompId: "main" });
    ed.must({ type: "layer.add", layerType: "video", opts: { assetId: asset.id, width: W, height: H, position: [W / 2, H / 2] } });
    try {
      await exportDirect(ed.project, dir, "main", { format: "png", out: join(dir, "layer") });
    } finally {
      rmSync(dirname(fileURLToPath(extractStills(clip, asset.id, 24).pattern)), { recursive: true, force: true }); // from .cache/stills
    }
    const drawn = ffmpeg(["-i", join(dir, "layer", "frame_00001.png"), "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
    COLOURS.forEach((c, k) => {
      const got = [...drawn.subarray(middle(k) * 3, middle(k) * 3 + 3)];
      expect(Math.max(...got.map((v, q) => Math.abs(v - c[q]))), `${c} was drawn as ${got}`).toBeLessThanOrEqual(1);
    });
  }, 60_000);

  it("a ProRes frame matches what the browser drew within one level", async () => {
    const [w, h] = [640, 360];
    const ed = new Editor({ ...makeProject("colour"), compositions: [makeComposition({ id: "main", width: w, height: h, fps: 24, duration: 2 / 24 })], activeCompId: "main" });
    const add = (layerType: any, opts: any) => (ed.must({ type: "layer.add", layerType, opts })[0] as { layerId: string }).layerId;
    const sky = add("shape", { shape: "rect", size: [w, h], position: [w / 2, h / 2] });
    ed.must({ type: "layer.update", layerId: sky, patch: { fill: { paint: { kind: "linear", stops: [{ offset: 0, color: { value: "#0b3d91" } }, { offset: 1, color: { value: "#f7b733" } }], start: { value: [-w / 2, 0] }, end: { value: [w / 2, 0] } } } } });
    const glass = add("solid", { color: "#00c853", width: 300, height: 160, position: [200, 260] });
    ed.must({ type: "prop.set", layerId: glass, path: "transform.opacity", value: 60 });
    add("solid", { color: "#d81b60", width: 200, height: 120, position: [500, 90] });
    ed.must({ type: "layer.update", layerId: sky, patch: { matte: { layerId: add("solid", { color: "#ffffff", width: w - 80, height: h, position: [w / 2, h / 2] }), mode: "alpha" } } });
    await exportDirect(ed.project, dir, "main", { format: "png", out: join(dir, "png") });
    await exportDirect(ed.project, dir, "main", { format: "prores4444", out: join(dir, "real.mov") });
    const drawn = ffmpeg(["-i", join(dir, "png", "frame_00000.png"), "-f", "rawvideo", "-pix_fmt", "rgba", "-"]);
    const [rgb, a] = [colours(join(dir, "real.mov")), alpha(join(dir, "real.mov"))];
    let [n, sum, far, alphaOff] = [0, 0, 0, 0];
    for (let i = 0; i < w * h; i++) {
      alphaOff = Math.max(alphaOff, Math.abs(a[i] - drawn[i * 4 + 3]));
      if (drawn[i * 4 + 3] === 0) continue;
      for (let q = 0; q < 3; q++) {
        const d = Math.abs(rgb[i * 3 + q] - drawn[i * 4 + q]);
        n++;
        sum += d;
        if (d > 1) far++;
      }
    }
    expect(alphaOff).toBe(0);
    expect(sum / n).toBeLessThan(0.5);
    expect(far / n).toBeLessThan(0.02); // compression next to hard edges
  }, 60_000);
});
