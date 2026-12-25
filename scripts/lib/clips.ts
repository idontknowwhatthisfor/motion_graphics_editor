/**
 * Video layers in an export. FFmpeg decodes the clip while the export runs and
 * each frame goes to Chrome as it is, as an uncompressed picture (BMP). Before,
 * the whole clip was first turned into PNG files, which took longer than
 * drawing them. Chrome's own player cannot do this: it does not open every
 * format and does not always land on the exact frame.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";

export interface ClipInfo {
  width: number;
  height: number;
  /** Frames at the export's frame rate; at least as many as there are. */
  count: number;
}

/** What FFmpeg does to every frame of a clip, with normal (not HDR) colours. */
export const clipFilter = (fps: number) => `fps=${fps},setparams=color_trc=iec61966-2-1`;

/** Size and length of a clip, or null when it has to go through Chrome as marked PNGs: HDR, or colours of old TV formats. */
export function clipInfo(src: string, fps: number): ClipInfo | null {
  const r = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height,color_transfer,color_primaries:stream_side_data=rotation:format=duration", "-of", "json", src], { encoding: "utf8" });
  if (r.status !== 0) return null;
  const { streams, format } = JSON.parse(r.stdout) as { streams?: Record<string, any>[]; format?: Record<string, string> };
  const s = streams?.[0];
  if (!s) return null;
  const marked = (value: string | undefined, plain: RegExp) => value !== undefined && !plain.test(value);
  if (marked(s.color_transfer, /^(bt709|smpte170m|bt2020-1[02]|iec61966-2-1|unknown)$/) || marked(s.color_primaries, /^(bt709|unknown)$/)) return null;
  const length = Number(format?.duration);
  if (!Number.isFinite(length)) return null;
  const turned = Math.abs(Number(s.side_data_list?.find((d: any) => d.rotation !== undefined)?.rotation ?? 0)) % 180 === 90;
  return { width: turned ? s.height : s.width, height: turned ? s.width : s.height, count: Math.ceil(length * fps) + 1 };
}

/** Header of an uncompressed picture with transparency: BGRA, top row first, plain sRGB numbers. */
function bmpHeader(width: number, height: number): Buffer {
  const b = Buffer.alloc(122);
  const size = width * height * 4;
  b.write("BM", 0, "latin1");
  b.writeUInt32LE(b.length + size, 2);
  b.writeUInt32LE(b.length, 10);
  b.writeUInt32LE(108, 14); // BITMAPV4HEADER, the oldest one with an alpha channel
  b.writeInt32LE(width, 18);
  b.writeInt32LE(-height, 22);
  b.writeUInt16LE(1, 26);
  b.writeUInt16LE(32, 28);
  b.writeUInt32LE(3, 30); // the channels are where these masks say
  b.writeUInt32LE(size, 34);
  [0x00ff0000, 0x0000ff00, 0x000000ff, 0xff000000].forEach((mask, i) => b.writeUInt32LE(mask, 54 + i * 4));
  b.write("BGRs", 70, "latin1"); // "sRGB", little endian
  return b;
}

/** Frames decoded ahead of the one being drawn, per run. */
const AHEAD = 3;
/** A frame this many further on is reached by reading on; beyond it a new run starts there. */
const READ_ON = 60;
/** Runs per clip: layers can show different parts of the same clip at once. */
const RUNS = 4;
/** How far before the wanted frame a run starts reading, in seconds. */
const RUN_UP = 1;
/** Decoding with all eight cores is hardly faster, and takes twice the memory (up to 300 MB per run). */
const THREADS = 4;
/** A run nobody has asked for this long is stopped (ms); its clip is probably over. */
const IDLE = 4000;

/** One FFmpeg process that decodes a clip from some frame on. */
class Run {
  private child: ChildProcess;
  private ready: Buffer[] = [];
  private part: Buffer;
  private filled = 0;
  private ended = false;
  private error = "";
  private wake: (() => void)[] = [];
  used = 0;

  constructor(src: string, info: ClipInfo, fps: number, private head: Buffer, public next: number) {
    const bytes = info.width * info.height * 4;
    this.part = this.blank(bytes);
    // Far into a clip: jump there, and let the filter count from the frame we want. The times are
    // those of the whole file, so it picks the same frames as when it reads from the start.
    const at = next / fps;
    const jump = next > READ_ON && at > RUN_UP;
    const seek = jump ? ["-ss", (at - RUN_UP).toFixed(6), "-copyts", "-start_at_zero"] : [];
    const filter = jump ? clipFilter(fps).replace(`fps=${fps}`, `fps=${fps}:start_time=${at.toFixed(9)}`) : clipFilter(fps);
    if (!jump) this.next = 0;
    this.child = spawn("ffmpeg", ["-v", "error", "-threads", String(THREADS), ...seek, "-i", src, "-map", "0:v:0", "-vf", filter, "-pix_fmt", "bgra", "-f", "rawvideo", "-"], { stdio: ["ignore", "pipe", "pipe"] });
    this.child.stderr!.on("data", (d) => (this.error += d));
    this.child.on("error", (e) => ((this.error = e.message), this.finish()));
    this.child.stdout!.on("end", () => this.finish());
    this.child.stdout!.on("data", (d: Buffer) => {
      for (let at = 0; at < d.length; ) {
        const n = Math.min(d.length - at, bytes - this.filled);
        d.copy(this.part, this.head.length + this.filled, at, at + n);
        at += n;
        this.filled += n;
        if (this.filled < bytes) continue;
        this.ready.push(this.part);
        this.part = this.blank(bytes);
        this.filled = 0;
        this.wake.splice(0).forEach((w) => w());
      }
      if (this.ready.length >= AHEAD) this.child.stdout!.pause();
    });
  }
  private blank(bytes: number): Buffer {
    const b = Buffer.allocUnsafe(this.head.length + bytes);
    this.head.copy(b);
    return b;
  }
  private finish() {
    this.ended = true;
    this.wake.splice(0).forEach((w) => w());
  }
  /** The next picture, or null after the last one. */
  async read(): Promise<Buffer | null> {
    while (!this.ready.length && !this.ended) await new Promise<void>((r) => this.wake.push(r));
    const b = this.ready.shift() ?? null;
    if (b) this.next++;
    else if (this.error && this.next === 0) throw new Error(`FFmpeg could not read it: ${this.error.trim()}`);
    this.child.stdout!.resume();
    return b;
  }
  stop() {
    this.child.kill("SIGKILL");
    this.finish();
  }
}

/** The frames of one clip, for whatever order an export asks for them in. */
export class ClipReader {
  private runs: Run[] = [];
  private shown = new Map<Run, { index: number; picture: Buffer }>();
  private head: Buffer;
  private busy: Promise<unknown> = Promise.resolve();
  /** The run that is being waited for. */
  private reading: Run | null = null;
  private tidy: ReturnType<typeof setInterval> | null = null;
  /** Frames in the clip, once a run has come to the end. */
  private length = Infinity;
  constructor(private src: string, private info: ClipInfo, private fps: number, private idle = IDLE) {
    this.head = bmpHeader(info.width, info.height);
  }

  /** Frame n as a .bmp; past the end, the last frame. */
  frame(n: number): Promise<Buffer> {
    const job = this.busy.then(() => this.find(n));
    this.busy = job.catch(() => undefined); // one at a time; the caller gets the error
    return job;
  }

  private async find(wanted: number): Promise<Buffer> {
    for (;;) {
      const n = Math.min(wanted, this.length - 1);
      // The run that has just shown it, or the one that gets there first.
      const near = this.runs.filter((r) => this.shown.get(r)?.index === n || (r.next <= n && n - r.next < READ_ON));
      let run = near.sort((a, b) => b.next - a.next)[0];
      if (!run) {
        if (this.runs.length >= RUNS) this.drop(this.runs.reduce((a, b) => (a.used < b.used ? a : b)));
        run = new Run(this.src, this.info, this.fps, this.head, n);
        this.runs.push(run);
        this.tidy ??= setInterval(() => this.stopIdle(), this.idle / 4).unref();
      }
      run.used = performance.now();
      this.reading = run;
      let picture: Buffer | null = this.shown.get(run)?.picture ?? null;
      while (run.next <= n) {
        const index = run.next;
        picture = await run.read();
        if (picture) this.shown.set(run, { index, picture });
        else if (index === 0) throw new Error("it has no pictures");
        else if (this.shown.has(run)) this.length = index;
        else {
          // This run started after the end. Go back, and read on from there until the end shows.
          this.drop(run);
          for (let k = Math.max(0, index - READ_ON); this.length === Infinity; k += READ_ON - 1) await this.find(k);
        }
        if (!picture) break;
      }
      run.used = performance.now();
      this.reading = null;
      if (picture) return picture;
    }
  }

  private stopIdle() {
    for (const r of this.runs) if (r !== this.reading && performance.now() - r.used > this.idle) this.drop(r);
  }
  private drop(run: Run) {
    run.stop();
    this.shown.delete(run);
    this.runs = this.runs.filter((r) => r !== run);
  }
  close() {
    if (this.tidy) clearInterval(this.tidy);
    this.runs.slice().forEach((r) => this.drop(r));
  }
}
