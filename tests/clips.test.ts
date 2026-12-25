/**
 * Video layers of an export are read straight from the clip (scripts/lib/
 * clips.ts). Every frame has to be the one that turning the whole clip into
 * PNG files gives, in whatever order the frames are asked for.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clipFilter, clipInfo, ClipReader } from "../scripts/lib/clips";

const HEADER = 122; // of the .bmp around the pixels
const ffmpeg = (...args: string[]) => {
  const r = spawnSync("ffmpeg", ["-v", "error", "-y", ...args], { encoding: "utf8", maxBuffer: 1 << 28 });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout;
};
const picture = (rate: string, seconds: number) => ["-f", "lavfi", "-i", `testsrc2=s=160x90:r=${rate}:d=${seconds}`];
const h264 = ["-c:v", "libx264", "-pix_fmt", "yuv420p"];

const clips: Record<string, { file: string; make: string[]; fps: number; frames: number }> = {
  "25 fps in a 30 fps comp": { file: "a.mp4", make: [...picture("25", 5), ...h264, "-bf", "3"], fps: 30, frames: 150 },
  "29.97 fps in a 24 fps comp": { file: "b.mp4", make: [...picture("30000/1001", 5), ...h264], fps: 24, frames: 120 },
  "sound that starts before the picture": { file: "c.mov", make: ["-f", "lavfi", "-i", "sine=d=6", "-itsoffset", "0.37", ...picture("24", 5), "-map", "1:v", "-map", "0:a", ...h264], fps: 24, frames: 129 },
  "see-through ProRes": { file: "d.mov", make: ["-f", "lavfi", "-i", "testsrc2=s=160x90:r=30:d=5,format=yuva444p10le,geq=lum='lum(X,Y)':cb='cb(X,Y)':cr='cr(X,Y)':a='mod(X+N*4,160)*6.3'", "-c:v", "prores_ks", "-profile:v", "4444"], fps: 30, frames: 150 },
};

describe("reading video clips for an export", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "mge-clips-"));
    for (const { file, make } of Object.values(clips)) ffmpeg(...make, join(dir, file));
  }, 30_000);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  for (const [name, { file, fps, frames }] of Object.entries(clips))
    it(`gives the right frames: ${name}`, async () => {
      const src = join(dir, file);
      const every = ffmpeg("-i", src, "-map", "0:v:0", "-fps_mode", "cfr", "-vf", clipFilter(fps), "-pix_fmt", "bgra", "-f", "framemd5", "-");
      const want = every.split("\n").filter((l) => l && !l.startsWith("#")).map((l) => l.split(",").pop()!.trim());
      expect(want).toHaveLength(frames);
      expect(new Set(want).size).toBeGreaterThan(90);
      const info = clipInfo(src, fps)!;
      expect(info).toMatchObject({ width: 160, height: 90 });
      expect(info.count).toBeGreaterThanOrEqual(frames);
      const reader = new ClipReader(src, info, fps);
      try {
        // On from the start, the same one twice, far ahead, the last ones, past the end, back again, and two places at once.
        const order = [0, 1, 2, 2, 3, 40, 100, 101, frames - 1, frames, info.count - 1, 5000, 5, 6, 70, 110, 71, 111, 72, 7];
        for (const n of order) {
          const bmp = await reader.frame(n);
          expect(bmp.toString("latin1", 0, 2)).toBe("BM");
          const got = createHash("md5").update(bmp.subarray(HEADER)).digest("hex");
          expect(want.indexOf(got), `frame ${n}`).toBe(want.indexOf(want[Math.min(n, frames - 1)]));
        }
        const together = await Promise.all([20, 21, 90, 22].map((n) => reader.frame(n)));
        expect(together.map((b) => createHash("md5").update(b.subarray(HEADER)).digest("hex"))).toEqual([20, 21, 90, 22].map((n) => want[n]));
      } finally {
        reader.close();
      }
    }, 30_000);

  it("stops decoding a clip nobody asks for any more, and picks it up again", async () => {
    const src = join(dir, "a.mp4");
    const reader = new ClipReader(src, clipInfo(src, 30)!, 30, 200);
    const running = () => (reader as unknown as { runs: unknown[] }).runs.length;
    const early = Buffer.from(await reader.frame(3));
    await Promise.all([reader.frame(100), reader.frame(4)]);
    expect(running()).toBe(2);
    await new Promise((r) => setTimeout(r, 500));
    expect(running()).toBe(0);
    expect((await reader.frame(3)).equals(early)).toBe(true);
    expect(running()).toBe(1);
    reader.close();
    expect(running()).toBe(0);
  }, 30_000);

  it("leaves HDR clips to Chrome, which has to convert them, and says what is wrong with a broken one", async () => {
    ffmpeg(...picture("24", 0.2), "-vf", "setparams=color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc", ...h264, join(dir, "hlg.mp4"));
    expect(clipInfo(join(dir, "hlg.mp4"), 24)).toBeNull();
    expect(clipInfo(join(dir, "missing.mp4"), 24)).toBeNull();
    await expect(new ClipReader(join(dir, "missing.mp4"), { width: 16, height: 16, count: 5 }, 24).frame(0)).rejects.toThrow(/missing\.mp4/);
  });
});
