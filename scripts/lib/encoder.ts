/**
 * Turns an export's raw frames into the finished file, with FFmpeg.
 *
 * A picture that stays on screen is compressed only once where the format lets
 * every frame stand on its own (ProRes, PNG). Many overlays move for a second
 * and then sit still, so this is most of their frames.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { constants, copyFileSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { repeatFrames } from "./mov";

export type ExportFormat = "prores4444" | "mp4" | "png" | "webm" | "gif" | "fusion";
export const EXPORT_FORMATS: ExportFormat[] = ["prores4444", "mp4", "png", "webm", "gif", "fusion"];
/** File extension per format; png is a folder of frames, fusion a folder with the .comp, .setting and media. */
export const EXPORT_EXT: Record<ExportFormat, string> = { prores4444: ".mov", mp4: ".mp4", png: "", webm: ".webm", gif: ".gif", fusion: "-fusion" };

export type AudioInput = { file: string; start: number; offset: number; duration: number; volume: number };

/**
 * Filters that turn the browser's RGB into video with Rec.709 numbers, marked
 * as such. Left alone, FFmpeg uses the old BT.601 numbers and marks nothing;
 * Resolve and most players then read HD video as Rec.709 and colours shift
 * (pure green by 40 levels). setparams marks the frames, which every encoder
 * here follows; the output options (-color_trc and so on) alone did not.
 */
const rec709 = (pixFmt: string) => `scale=out_color_matrix=bt709:out_range=tv,format=${pixFmt},setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv`;

/** Frames as plain RGBA bytes instead of PNG files. `apple`: use Apple's ProRes encoder (see checkProRes). */
export interface RawFrames {
  width: number;
  height: number;
  apple?: boolean;
}

export function ffmpegArgs(format: ExportFormat, fps: number, out: string, raw?: RawFrames): string[] {
  const from = raw ? ["-f", "rawvideo", "-pix_fmt", "rgba", "-s", `${raw.width}x${raw.height}`] : ["-f", "image2pipe", "-c:v", "png"];
  const input = ["-y", "-hide_banner", "-loglevel", "error", ...from, "-framerate", String(fps), "-i", "-"];
  if (format === "png")
    // Quick compression; the files are about as large as Chrome's.
    return [...input, "-compression_level", "1", "-pred", "up", "-start_number", "0", join(out, "%05d.png")];
  if (format === "prores4444" && raw?.apple) return [...input, "-vf", rec709("ayuv64le"), "-c:v", "prores_videotoolbox", "-profile:v", "4444", "-allow_sw", "1", "-r", String(fps), out];
  if (format === "prores4444")
    // ProRes 4444 with straight alpha; "apl0" vendor tag helps Resolve/FCP.
    return [...input, "-vf", rec709("yuva444p10le"), "-c:v", "prores_ks", "-profile:v", "4444", "-pix_fmt", "yuva444p10le", "-alpha_bits", "16", "-vendor", "apl0", "-r", String(fps), out];
  if (format === "mp4")
    // Flattened on black by premultiplying, not by overlaying a black source: Chrome
    // writes opaque frames as RGB and others as RGBA, FFmpeg restarts the filters at
    // every switch, and a restarted source left black frames in the video.
    return [...input, "-vf", `format=gbrap,premultiply=inplace=1,format=gbrp,setsar=1,${rec709("yuv420p")}`, "-c:v", "libx264", "-crf", "18", "-preset", "medium", "-movflags", "+faststart", "-r", String(fps), out];
  if (format === "webm")
    // VP9 with alpha (yuva420p); alt-ref frames must be off for alpha.
    return [...input, "-vf", rec709("yuva420p"), "-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p", "-b:v", "0", "-crf", "28", "-auto-alt-ref", "0", "-row-mt", "1", "-deadline", "good", "-cpu-used", "4", "-r", String(fps), out];
  if (format === "gif")
    // One pass: palettegen buffers the frames, paletteuse keeps 1-bit transparency.
    return [...input, "-filter_complex", "[0:v]split[a][b];[a]palettegen=reserve_transparent=1:stats_mode=diff[p];[b][p]paletteuse=dither=sierra2_4a:alpha_threshold=128", "-loop", "0", "-r", String(fps), out];
  throw new Error(`No ffmpeg args for ${format}`);
}

/** FFmpeg arguments that lay the audio layers over the rendered video. */
export function muxArgs(video: string, audio: AudioInput[], duration: number, format: ExportFormat, out: string): string[] {
  const chains = audio.map((a, i) => {
    const ms = Math.round(a.start * 1000);
    return `[${i + 1}:a]atrim=start=${a.offset.toFixed(4)}:duration=${a.duration.toFixed(4)},asetpts=PTS-STARTPTS,volume=${a.volume.toFixed(3)},adelay=${ms}:all=1[a${i}]`;
  });
  // asetpts=N/SR/TB: with inputs starting at different times amix's timestamps
  // are offset, and the time-based atrim then dropped the opening seconds (a
  // split video's first half went silent). Counting samples restores time 0.
  const mix = `${audio.map((_, i) => `[a${i}]`).join("")}amix=inputs=${audio.length}:normalize=0:duration=longest,asetpts=N/SR/TB,apad,atrim=0:${duration.toFixed(4)}[aout]`;
  const codec = format === "mp4" ? ["-c:a", "aac", "-b:a", "256k"] : format === "webm" ? ["-c:a", "libopus", "-b:a", "192k"] : ["-c:a", "pcm_s24le"];
  return ["-v", "error", "-y", "-i", video, ...audio.flatMap((a) => ["-i", a.file]), "-filter_complex", [...chains, mix].join(";"), "-map", "0:v", "-map", "[aout]", "-c:v", "copy", ...codec, "-t", duration.toFixed(4), out];
}

export interface EncoderJob {
  format: ExportFormat;
  /** Finished file; for "png" the folder the frames go in. */
  out: string;
  /** Folder for unfinished files. */
  work: string;
  width: number;
  height: number;
  fps: number;
  total: number;
  audio: AudioInput[];
  /** Seconds of video, for the sound. */
  duration: number;
}

/** Run FFmpeg to the end; the error says what FFmpeg said. */
export function runFfmpeg(args: string[], input?: Buffer): Promise<void> {
  return new Promise((ok, fail) => {
    const p = spawn("ffmpeg", args, { stdio: [input ? "pipe" : "ignore", "ignore", "pipe"] });
    let said = "";
    p.stderr!.on("data", (d) => (said += d));
    p.on("error", fail);
    p.on("close", (code) => (code === 0 ? ok() : fail(new Error(`ffmpeg failed (${code}): ${said.trim()}`))));
    if (input) {
      p.stdin!.on("error", () => undefined); // reported when it closes
      p.stdin!.end(input);
    }
  });
}

/** The RGBA pixels of a PNG, scaled to a size if it has another one. */
export function pixelsOf(png: Buffer, width = -1, height = -1): Promise<Buffer> {
  return new Promise((ok, fail) => {
    const p = spawn("ffmpeg", ["-v", "error", "-f", "png_pipe", "-i", "-", "-vf", `scale=${width}:${height}`, "-f", "rawvideo", "-pix_fmt", "rgba", "-"], { stdio: ["pipe", "pipe", "ignore"] });
    const parts: Buffer[] = [];
    p.stdout.on("data", (d) => parts.push(d));
    p.stdin.on("error", () => undefined);
    p.on("error", fail);
    p.on("close", (code) => (code === 0 ? ok(Buffer.concat(parts)) : fail(new Error("a screenshot could not be read"))));
    p.stdin.end(png);
  });
}

/** Rename, or copy when the target is on another disk. */
function move(from: string, to: string) {
  try {
    renameSync(from, to);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
    copyFileSync(from, to);
    rmSync(from, { force: true });
  }
}

/**
 * Add the sound and put a rendered video in its place, once it is complete.
 * `writeOut`: its index repeats frames, which is only for FFmpeg; the finished
 * file has every frame.
 */
export async function placeVideo({ audio, duration, format, out, work }: EncoderJob, video: string, writeOut: boolean): Promise<void> {
  mkdirSync(dirname(out), { recursive: true });
  const finished = join(work, `finished${extname(out)}`);
  const place = async (args: string[] | null) => {
    if (args) await runFfmpeg(args);
    move(args ? finished : video, out);
  };
  const silent = writeOut ? ["-v", "error", "-y", "-i", video, "-map", "0:v", "-c", "copy", finished] : null;
  if (!audio.length) return place(silent);
  try {
    await place(muxArgs(video, audio, duration, format, finished));
  } catch (e) {
    await place(silent); // keep the picture even if the sound fails
    throw new Error(`Video exported without sound; audio mix failed: ${(e as Error).message}`);
  }
}

interface ProResWays {
  /** Apple's own encoder: about three times as fast as FFmpeg's, on a fifth of the processor time. */
  apple: boolean;
  /** Frames that stay can be listed again in the file. */
  repeat: boolean;
}
const proresWays = new Map<string, Promise<ProResWays>>();
/** Try both on a two-frame clip of this size, so an export never finds out halfway. */
export function checkProRes(work: string, width: number, height: number): Promise<ProResWays> {
  const key = `${width}x${height}`;
  let p = proresWays.get(key);
  if (!p) {
    p = (async () => {
      const file = join(work, "check.mov");
      const again = join(work, "check-again.mov");
      const encode = (apple: boolean) => runFfmpeg(ffmpegArgs("prores4444", 25, file, { width, height, apple }), Buffer.alloc(width * height * 8, 100));
      let apple = process.platform === "darwin";
      if (apple) await encode(true).catch(() => (apple = false));
      if (!apple) await encode(false);
      try {
        repeatFrames(file, [1, 3]);
        await runFfmpeg(["-v", "error", "-y", "-i", file, "-c", "copy", again]);
        return { apple, repeat: true };
      } catch {
        return { apple, repeat: false }; // a file laid out in a way repeatFrames does not know
      } finally {
        [file, again].forEach((f) => rmSync(f, { force: true }));
      }
    })();
    p.catch(() => proresWays.delete(key));
    proresWays.set(key, p);
  }
  return p;
}

export class FrameEncoder {
  private times: number[] = [];
  private failure: Error | null = null;
  private said = "";
  private closed: Promise<void>;
  private constructor(
    private job: EncoderJob,
    private ff: ChildProcess,
    private file: string,
    /** Frames that stay are counted instead of compressed again. */
    private once: boolean,
  ) {
    ff.stderr!.on("data", (d) => (this.said += d));
    ff.stdin!.on("error", () => undefined); // FFmpeg stopped reading; `closed` says why
    this.closed = new Promise((ok, fail) => {
      ff.on("error", fail);
      ff.on("close", (code) => (code === 0 ? ok() : fail(new Error(`ffmpeg failed (${code}): ${this.said.trim()}`))));
    });
    this.closed.catch((e) => (this.failure = e));
  }

  static async start(job: EncoderJob): Promise<FrameEncoder> {
    const { format, work, width, height, fps } = job;
    const ways = format === "prores4444" ? await checkProRes(work, width, height) : null;
    const file = format === "png" ? join(work, "frames") : join(work, `video${extname(job.out)}`);
    if (format === "png") mkdirSync(file, { recursive: true });
    const ff = spawn("ffmpeg", ffmpegArgs(format, fps, file, { width, height, apple: ways?.apple }), { stdio: ["pipe", "ignore", "pipe"] });
    return new FrameEncoder(job, ff, file, format === "png" || !!ways?.repeat);
  }

  /** Add the next frame. Its pixels may be reused once this resolves. */
  async add(pixels: Buffer, same: boolean): Promise<void> {
    if (this.once && same && this.times.length) {
      this.times[this.times.length - 1]++;
      return;
    }
    this.times.push(1);
    await new Promise<void>((ok) => this.ff.stdin!.write(pixels, () => ok()));
    if (this.failure) throw this.failure;
  }

  /** Finish the file and put it in its place. */
  async finish(): Promise<void> {
    this.ff.stdin!.end();
    await this.closed;
    if (this.job.format === "png") return this.placeFrames();
    const stays = this.times.some((n) => n > 1);
    if (stays) repeatFrames(this.file, this.times);
    await placeVideo(this.job, this.file, stays);
  }
  private placeFrames() {
    const { out } = this.job;
    mkdirSync(out, { recursive: true });
    const name = (i: number) => join(out, `frame_${String(i).padStart(5, "0")}.png`);
    let i = 0;
    this.times.forEach((n, k) => {
      const first = name(i);
      move(join(this.file, `${String(k).padStart(5, "0")}.png`), first);
      // A clone takes no space on the Mac's disk; elsewhere it is an ordinary copy.
      for (i++; --n > 0; i++) copyFileSync(first, name(i), constants.COPYFILE_FICLONE);
    });
  }

  /** Stop now. Nothing has been put at `out` yet. */
  async cancel(): Promise<void> {
    this.ff.kill("SIGKILL");
    await this.closed.catch(() => undefined);
    if (this.job.format !== "png" && existsSync(this.file)) rmSync(this.file, { force: true });
  }
}
