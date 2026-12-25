/**
 * From raw frames to finished files (scripts/lib/encoder.ts, mov.ts). Frames
 * that stay are compressed once and repeated, and nobody may notice.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkProRes, EXPORT_EXT, ffmpegArgs, FrameEncoder, runFfmpeg, type EncoderJob, type ExportFormat } from "../scripts/lib/encoder";
import { repeatFrames } from "../scripts/lib/mov";
import { probe } from "../scripts/lib/node-export";

const [W, H, FPS] = [160, 90, 25];
const COLOURS = [[200, 30, 30, 255], [30, 160, 60, 255], [40, 60, 200, 128], [240, 220, 60, 255]];
const flat = (k: number) => Buffer.from(new Uint8Array(W * H * 4).map((_, i) => COLOURS[k][i % 4]));
const read = (args: string[]) => {
  const r = spawnSync("ffmpeg", ["-v", "error", ...args], { maxBuffer: 1 << 28 });
  expect(r.status, String(r.stderr)).toBe(0);
  return r.stdout;
};
const hashes = (file: string) =>
  read(["-i", file, "-map", "0:v", "-f", "framemd5", "-"]).toString().split("\n").filter((l) => l && !l.startsWith("#")).map((l) => l.split(",").pop()!.trim());

describe("finished files", () => {
  let dir: string;
  beforeAll(() => void (dir = mkdtempSync(join(tmpdir(), "mge-encoder-"))));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** Encode frames showing COLOURS[k] for as long as `runs` says. */
  async function encode(format: ExportFormat, runs: [number, number][], extra: Partial<EncoderJob> = {}): Promise<string> {
    const work = mkdtempSync(join(dir, "work-"));
    const total = runs.reduce((n, [, times]) => n + times, 0);
    const out = join(dir, `${format}-${total}${EXPORT_EXT[format]}`);
    const e = await FrameEncoder.start({ format, out, work, width: W, height: H, fps: FPS, total, audio: [], duration: total / FPS, ...extra });
    const pixels = Buffer.alloc(W * H * 4); // reused for every frame, as in an export
    for (const [k, times] of runs) {
      flat(k).copy(pixels);
      for (let i = 0; i < times; i++) await e.add(pixels, i > 0);
    }
    expect(existsSync(out)).toBe(false); // nothing half-finished in its place
    await e.finish();
    return out;
  }
  const RUNS: [number, number][] = [[0, 1], [1, 40], [2, 1], [3, 7], [0, 2]];
  const SHOWN = RUNS.flatMap(([k, times]) => Array<number>(times).fill(k));

  for (const format of ["prores4444", "png", "mp4", "webm"] as const)
    it(`${format}: every frame is there, in order, also those that stay`, async () => {
      const out = await encode(format, RUNS);
      const input = format === "png" ? ["-f", "image2", "-i", join(out, "frame_%05d.png")] : [...(format === "webm" ? ["-c:v", "libvpx-vp9"] : []), "-i", out];
      const rgba = read([...input, "-vf", "scale=in_color_matrix=bt709:in_range=tv:out_range=pc:flags=accurate_rnd+full_chroma_int,format=gbrap,format=rgba", "-f", "rawvideo", "-"]);
      const middle = SHOWN.map((_, f) => [...rgba.subarray((f * H + H / 2) * W * 4 + W * 2, (f * H + H / 2) * W * 4 + W * 2 + 4)]);
      expect(rgba.length).toBe(W * H * 4 * SHOWN.length);
      const near = format === "png" ? 0 : format === "prores4444" ? 1 : 5;
      SHOWN.forEach((k, f) => {
        const [r, g, b, a] = COLOURS[k];
        const want = format === "mp4" ? [r, g, b].map((v) => Math.round((v * a) / 255)).concat(255) : [r, g, b, a]; // over black
        expect(Math.max(...middle[f].map((v, i) => Math.abs(v - want[i]))), `frame ${f}: ${middle[f]} instead of ${want}`).toBeLessThanOrEqual(near);
      });
      if (format === "png") return expect(readdirSync(out)).toHaveLength(SHOWN.length);
      expect(await probe(out)).toMatchObject({ frames: SHOWN.length, fps: "25/1", width: W, height: H, hasAlpha: format !== "mp4" });
    }, 30_000);

  it("a picture that stays keeps its sound in time", async () => {
    const tone = join(dir, "tone.wav");
    await runFfmpeg(["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", tone]);
    const out = await encode("prores4444", [[1, 1], [2, 74]], { audio: [{ file: tone, start: 1, offset: 0, duration: 1, volume: 1 }] });
    expect(await probe(out)).toMatchObject({ frames: 75, codec: "prores", profile: "4444" });
    const sound = read(["-i", out, "-map", "0:a", "-ac", "1", "-ar", "1000", "-f", "s16le", "-"]);
    const loud = (from: number, to: number) => Math.max(...Array.from({ length: (to - from) * 1000 }, (_, i) => Math.abs(sound.readInt16LE((from * 1000 + i) * 2))));
    expect(Math.abs(sound.length / 2000 - 3)).toBeLessThan(0.05);
    expect([loud(0, 0.9), loud(2.1, 2.9)]).toEqual([0, 0]);
    expect(loud(1.1, 1.9)).toBeGreaterThan(1000);
  }, 30_000);

  it("keeps the picture when the sound cannot be added, and says so", async () => {
    const out = join(dir, "prores4444-4.mov");
    await expect(encode("prores4444", [[0, 3], [1, 1]], { audio: [{ file: join(dir, "nothing.wav"), start: 0, offset: 0, duration: 1, volume: 1 }] })).rejects.toThrow(/without sound/);
    expect(await probe(out)).toMatchObject({ frames: 4 });
  }, 30_000);

  it("both ProRes encoders give files whose frames can be listed again", async () => {
    const kinds = process.platform === "darwin" ? [true, false] : [false];
    for (const apple of kinds) {
      const [once, again, copy] = ["once", "again", "copy"].map((n) => join(dir, `${n}-${apple}.mov`));
      await runFfmpeg(ffmpegArgs("prores4444", FPS, once, { width: W, height: H, apple }), Buffer.concat([0, 1, 2, 3].map(flat)));
      const four = hashes(once);
      expect(new Set(four).size).toBe(4);
      copyFileSync(once, again);
      const times = [3, 1, 400, 2];
      repeatFrames(again, times);
      const want = times.flatMap((n, i) => Array<string>(n).fill(four[i]));
      expect(hashes(again)).toEqual(want);
      await runFfmpeg(["-v", "error", "-y", "-i", again, "-c", "copy", copy]);
      expect(hashes(copy)).toEqual(want);
      expect(await probe(copy)).toMatchObject({ frames: 406, fps: "25/1", pixFmt: (await probe(once)).pixFmt });
      expect(() => repeatFrames(copyOf(once), [1, 1])).toThrow(/4 frames instead of 2/);
    }
    function copyOf(file: string) {
      copyFileSync(file, `${file}.copy.mov`);
      return `${file}.copy.mov`;
    }
  }, 30_000);

  it("on a Mac, ProRes comes from Apple's encoder, at any size", async () => {
    for (const [w, h] of [[1920, 1080], [161, 91], [64, 48]]) {
      const work = join(dir, `check-${w}`);
      mkdirSync(work);
      expect(await checkProRes(work, w, h)).toEqual({ apple: process.platform === "darwin", repeat: true });
      expect(readdirSync(work)).toEqual([]);
    }
  }, 30_000);

  it("says why when FFmpeg stops, and cleans up on a cancel", async () => {
    const work = mkdtempSync(join(dir, "fail-"));
    const job: EncoderJob = { format: "mp4", out: join(dir, "odd.mp4"), work, width: 33, height: 33, fps: FPS, total: 3, audio: [], duration: 1 };
    const broken = await FrameEncoder.start(job);
    await expect((async () => {
      for (let i = 0; i < 200; i++) await broken.add(Buffer.alloc(33 * 33 * 4), false);
      await broken.finish();
    })()).rejects.toThrow(/ffmpeg failed .*divisible by 2/s);
    const stopped = await FrameEncoder.start({ ...job, format: "prores4444", out: join(dir, "stopped.mov") });
    await stopped.add(Buffer.alloc(33 * 33 * 4), false);
    await stopped.cancel();
    expect([existsSync(join(dir, "odd.mp4")), existsSync(join(dir, "stopped.mov"))]).toEqual([false, false]);
  }, 30_000);
});
