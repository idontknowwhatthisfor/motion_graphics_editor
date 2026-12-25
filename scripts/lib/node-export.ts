/**
 * Node-side compile, frame rendering and export.
 *
 * Three ways to frames share the compiled HyperFrames HTML:
 *  1. Raw (the default): Chrome draws each frame on a canvas and sends the
 *     pixels over (src/compiler/capture.ts, frame-server.ts); encoder.ts turns
 *     them into a file.
 *  2. Screenshots: Playwright PNGs with a transparent background, from two
 *     pages in parallel. Slow; used when 1 fails, and for frame checks.
 *  3. HyperFrames CLI (`npx hyperframes render --format mov`): the engine
 *     the PRD chose; `npm run export -- --engine hyperframes`.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Browser, Page } from "playwright";
import { compileToFusion } from "../../src/compiler/fusion";
import { compileToHyperFrames, exportedAssetPath, usedCompositions, type CompiledComposition } from "../../src/compiler/hyperframes";
import { valueAt } from "../../src/core/interpolate";
import type { Asset, AudioLayer, Composition, Project } from "../../src/core/types";
import { ClipReader, clipInfo } from "./clips";
import { ffmpegArgs, FrameEncoder, pixelsOf, placeVideo, type AudioInput, type EncoderJob, type ExportFormat } from "./encoder";
import { CaptureError, FrameServer } from "./frame-server";
export { EXPORT_EXT, EXPORT_FORMATS, ffmpegArgs, muxArgs, type ExportFormat } from "./encoder";

export const ROOT = process.env.MGE_ROOT ?? resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const require = createRequire(import.meta.url);

export function runtimeJs(): string {
  const p = join(ROOT, "src/compiler/runtime.generated.js");
  if (!existsSync(p)) throw new Error("Runtime not built. Run: npm run build:runtime");
  return readFileSync(p, "utf8");
}

/** A video asset as numbered pictures: address with %05d for the number (from 1). */
type Stills = { pattern: string; fps: number; count: number };

/**
 * Turn a video asset into numbered PNG stills at `fps` (ED-23), cached in
 * .cache/stills/ until the source file changes. Chrome cannot seek every
 * codec (ProRes, HEVC with alpha) frame-accurately; FFmpeg can. Exports read
 * most clips without this (clips.ts).
 */
export function extractStills(src: string, assetId: string, fps: number): Stills {
  const st = statSync(src);
  const dir = join(ROOT, ".cache", "stills", `${assetId}_${fps}_${Math.round(st.mtimeMs)}_${st.size}_srgb`);
  const done = join(dir, "done.json");
  if (!existsSync(done)) {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    // Rec.709 clips are marked with the camera's curve. FFmpeg passes that mark on to the stills, and
    // Chrome would undo the curve and draw them up to 12 levels darker than the clip. Marked as sRGB
    // the numbers stay what they are. HDR clips keep their mark: those do need converting.
    const curve = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=color_transfer", "-of", "csv=p=0", src], { encoding: "utf8" }).stdout ?? "";
    const sdr = /^(bt709|smpte170m|bt2020-1[02])\b/.test(curve.trim());
    const vf = `fps=${fps}${sdr ? ",setparams=color_trc=iec61966-2-1" : ""}`;
    const r = spawnSync("ffmpeg", ["-v", "error", "-y", "-i", src, "-vf", vf, "-pix_fmt", "rgba", join(dir, "%05d.png")], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`Could not read video ${src}: ${r.stderr || r.error?.message}`);
    writeFileSync(done, JSON.stringify({ count: readdirSync(dir).filter((f) => f.endsWith(".png")).length }));
  }
  const { count } = JSON.parse(readFileSync(done, "utf8")) as { count: number };
  return { pattern: pathToFileURL(dir).href + "/%05d.png", fps, count };
}

/**
 * Write a self-contained HyperFrames project folder. With `stills`, video
 * layers are drawn from FFmpeg-extracted frames (direct exporter and frame
 * checks; `read` supplies them another way than as PNG files); without it they
 * stay <video> elements (HyperFrames CLI).
 */
export function writeHyperFramesProject(
  project: Project,
  projectDir: string,
  outDir: string,
  compId?: string,
  stills?: { fps: number; read?: (asset: Asset, src: string) => Stills },
): CompiledComposition {
  mkdirSync(join(outDir, "assets"), { recursive: true });
  const videoFrames: Record<string, Stills> = {};
  if (stills) {
    const { fps, read = (a: Asset, src: string) => extractStills(src, a.id, fps) } = stills;
    const used = usedCompositions(project, compId ?? project.activeCompId);
    const videoAssetIds = new Set(used.flatMap((c) => c.layers.filter((l) => l.type === "video").map((l) => (l as { assetId: string }).assetId)));
    for (const a of project.assets) if (videoAssetIds.has(a.id) && !a.src.startsWith("data:")) videoFrames[a.id] = read(a, isAbsolute(a.src) ? a.src : join(projectDir, a.src));
  }
  const compiled = compileToHyperFrames(project, { compId, runtimeJs: runtimeJs(), gsapSrc: "assets/gsap.min.js", videoFrames });
  writeFileSync(join(outDir, "index.html"), compiled.html);
  copyFileSync(require.resolve("gsap/dist/gsap.min.js"), join(outDir, "assets/gsap.min.js"));
  for (const a of compiled.assets) {
    if (a.src.startsWith("data:")) continue;
    const src = isAbsolute(a.src) ? a.src : join(projectDir, a.src);
    const dest = join(outDir, exportedAssetPath(a));
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(src, dest);
  }
  return compiled;
}

export const MAC_CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

/**
 * The browser used for export, frame checks, tests AND HyperFrames: Google
 * Chrome, never a downloaded Chromium. Override with MGE_CHROME (any Chrome
 * binary). /opt/pw-browsers/chromium is only used in the cloud build
 * container, which has no Chrome.
 */
export function chromePath(): string {
  const p = process.env.MGE_CHROME || process.env.MGE_CHROMIUM;
  if (p) {
    if (!existsSync(p)) throw new Error(`MGE_CHROME points to a missing file: ${p}`);
    return p;
  }
  if (process.platform === "darwin") {
    if (existsSync(MAC_CHROME)) return MAC_CHROME;
    const user = join(process.env.HOME ?? "", MAC_CHROME);
    if (existsSync(user)) return user;
    throw new Error("Google Chrome was not found in /Applications. Install it from google.com/chrome, or set MGE_CHROME to its binary.");
  }
  for (const c of ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/opt/google/chrome/chrome", "/opt/pw-browsers/chromium"]) if (existsSync(c)) return c;
  throw new Error("Google Chrome was not found. Set MGE_CHROME to its binary.");
}

/** Environment that makes the HyperFrames CLI use the same Chrome. */
export function hyperframesEnv(): NodeJS.ProcessEnv {
  return { ...process.env, HYPERFRAMES_BROWSER_PATH: chromePath() };
}

export async function launchBrowser(extra: string[] = []): Promise<Browser> {
  const { chromium } = await import("playwright");
  return chromium.launch({ executablePath: chromePath(), args: ["--disable-gpu-vsync", "--font-render-hinting=none", ...extra] });
}

/** Open a compiled composition: its folder, or the address of its index.html. */
export async function openComposition(browser: Browser, htmlDir: string, width: number, height: number, scale = 1): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: scale });
  const page = await ctx.newPage();
  await page.goto(/^https?:/.test(htmlDir) ? htmlDir : pathToFileURL(join(htmlDir, "index.html")).href, { waitUntil: "load" });
  await page.evaluate(() => (document as Document).fonts.ready);
  return page;
}

export async function seekAndShoot(page: Page, t: number): Promise<Buffer> {
  await page.evaluate((tt) => {
    (window as unknown as { __mgeSeek: (t: number) => void }).__mgeSeek(tt);
    // Video stills and images must be decoded before the screenshot.
    const imgs = Array.from(document.querySelectorAll("image")).map((el) => {
      const i = new Image();
      i.src = el.getAttribute("href") ?? "";
      return i.decode().catch(() => undefined);
    });
    return Promise.all(imgs).then(() => new Promise((r) => requestAnimationFrame(() => r(null))));
  }, t);
  return page.locator("#root").screenshot({ omitBackground: true, type: "png" });
}

/** Chrome pages taking screenshots side by side during an export (kp's 8 GB Mac: keep it small). */
export const EXPORT_PAGES = 2;

/**
 * Run `render(i, slot)` for i = 0..total-1 on `slots` parallel slots and yield
 * the results in order. Frame i always runs on slot i % slots, and a slot only
 * starts its next frame once its last one was taken, so at most `slots`
 * results are ever in flight or waiting (bounded memory).
 */
export async function* inOrder<T>(total: number, slots: number, render: (i: number, slot: number) => Promise<T>): AsyncGenerator<T> {
  const n = Math.max(1, Math.min(Math.floor(slots) || 1, total));
  const pending: Promise<T>[] = [];
  const start = (i: number) => {
    if (i >= total) return;
    const p = render(i, i % n);
    p.catch(() => undefined); // reported when awaited below; never an unhandled rejection after a cancel
    pending.push(p);
  };
  for (let i = 0; i < n; i++) start(i);
  for (let i = 0; i < total; i++) {
    const result = await pending.shift()!;
    start(i + n);
    yield result;
  }
}

export interface ExportOptions {
  format: ExportFormat;
  out: string;
  fps?: number;
  /** Output width; height follows the composition's aspect ratio. */
  width?: number;
  /** "screenshots" skips the quick way of getting frames out of Chrome (default: only when that fails). */
  engine?: "raw" | "screenshots";
  /** Chrome pages taking screenshots in parallel (default EXPORT_PAGES). */
  pages?: number;
  onProgress?: (done: number, total: number) => void;
  signal?: AbortSignal;
}

/** Export a composition to a file (or, for "png" and "fusion", a folder). */
export async function exportDirect(project: Project, projectDir: string, compId: string | undefined, opts: ExportOptions): Promise<{ out: string; frames: number; notes?: string[] }> {
  if (opts.format === "fusion") return exportFusion(project, projectDir, compId, opts);
  const comp = project.compositions.find((c) => c.id === (compId ?? project.activeCompId)) ?? project.compositions[0];
  const fps = opts.fps ?? comp.fps;
  const scale = opts.width ? opts.width / comp.width : 1;
  // These two store colour at half size, so they only have even sizes.
  const step = opts.format === "mp4" || opts.format === "webm" ? 2 : 1;
  const out = resolve(opts.out);
  const work = join(ROOT, ".cache", `export-${randomUUID()}`);
  const job: EncoderJob = {
    format: opts.format,
    out,
    work,
    width: Math.round((comp.width * scale) / step) * step,
    height: Math.round((comp.height * scale) / step) * step,
    fps,
    total: Math.round(comp.duration * fps),
    audio: opts.format === "png" || opts.format === "gif" ? [] : audioInputs(project, comp.id, projectDir),
    duration: comp.duration,
  };
  const notes: string[] = [];
  mkdirSync(work, { recursive: true });
  try {
    if (opts.engine !== "screenshots")
      try {
        await exportRaw(project, projectDir, comp, job, opts);
        return { out, frames: job.total };
      } catch (e) {
        if (!(e instanceof CaptureError) || opts.signal?.aborted) throw e;
        notes.push(`Chrome could not hand over its frames the quick way (${e.message}), so this export used the slower one. The result is the same.`);
      }
    await exportScreenshots(project, projectDir, comp, job, opts, scale);
    return { out, frames: job.total, ...(notes.length ? { notes } : {}) };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Compile a composition into a folder and serve it to Chrome. Video layers are read from their files as they are needed. */
export async function serveComposition(project: Project, projectDir: string, dir: string, compId: string, fps: number): Promise<FrameServer> {
  const server = await FrameServer.start(dir);
  try {
    writeHyperFramesProject(project, projectDir, dir, compId, {
      fps,
      read: (asset, src) => {
        const info = clipInfo(src, fps);
        if (info) return { pattern: server.addClip(asset.id, new ClipReader(src, info, fps)), fps, count: info.count };
        const stills = extractStills(src, asset.id, fps);
        return { ...stills, pattern: server.addFolder(asset.id, dirname(fileURLToPath(stills.pattern))) };
      },
    });
    return server;
  } catch (e) {
    server.close();
    throw e;
  }
}

/** Raw pixels straight from Chrome (see frame-server.ts and src/compiler/capture.ts). */
async function exportRaw(project: Project, projectDir: string, comp: Composition, job: EncoderJob, opts: ExportOptions) {
  const { width, height, fps, total, work } = job;
  const server = await serveComposition(project, projectDir, work, comp.id, fps);
  const cancel = () => server.stop(new Error("Export cancelled"));
  opts.signal?.addEventListener("abort", cancel);
  const starting = FrameEncoder.start(job);
  starting.catch(() => undefined); // awaited below, unless Chrome fails first
  let browser: Browser | null = null;
  let encoder: FrameEncoder | null = null;
  try {
    [browser, encoder] = await Promise.all([launchBrowser(["--disable-frame-rate-limit", "--js-flags=--expose-gc"]), starting]);
    const middle = Math.floor(total / 2);
    const expected = screenshot(browser, server.page, comp, job, middle / fps).catch(() => null); // no screenshot, no opinion
    let drawn: Buffer | null = null;
    let done = 0;
    for await (const { pixels, same } of server.frames(browser, { width, height, fps, total })) {
      if (opts.signal?.aborted) throw new Error("Export cancelled");
      if (done === middle) drawn = Buffer.from(pixels);
      await encoder.add(pixels, same);
      done++; // not inside the optional call: it is skipped when nobody listens
      opts.onProgress?.(done, total);
    }
    const seen = await expected;
    if (drawn && seen && !looksLike(drawn, seen)) throw new CaptureError("a frame did not look like the page");
    await encoder.finish();
  } catch (e) {
    await (encoder ?? (await starting.catch(() => null)))?.cancel();
    throw e;
  } finally {
    opts.signal?.removeEventListener("abort", cancel);
    server.close();
    await browser?.close();
  }
}

/** One frame the ordinary way, as RGBA in the size of the export. */
async function screenshot(browser: Browser, page: string, comp: Composition, { width, height }: EncoderJob, t: number): Promise<Buffer> {
  const open = await openComposition(browser, page, comp.width, comp.height, width / comp.width);
  const png = await seekAndShoot(open, t);
  await open.context().close();
  return pixelsOf(png, width, height); // Chrome may round the size the other way
}

/**
 * Whether two pictures show the same thing. The quick way of getting frames is
 * a young part of Chrome, which updates itself, so every export compares one of
 * its frames with a screenshot. They are never exactly equal (edges, rounding);
 * this is for a layer that is missing or colours that are off.
 */
export function looksLike(a: Buffer, b: Buffer): boolean {
  if (a.length !== b.length) return false;
  let off = 0;
  for (let i = 0; i < a.length; i += 4) {
    const [p, q] = [a[i + 3], b[i + 3]];
    let far = Math.abs(p - q);
    for (let c = 0; c < 3; c++) far = Math.max(far, Math.abs(a[i + c] * p - b[i + c] * q) / 255);
    if (far > 24) off++;
  }
  return off / (a.length / 4) < 0.03;
}

/** A screenshot per frame, as PNGs from pages drawing side by side. Slow, but every Chrome can do it. */
async function exportScreenshots(project: Project, projectDir: string, comp: Composition, job: EncoderJob, opts: ExportOptions, scale: number) {
  const { format, out, work, fps, total } = job;
  const check = () => {
    if (opts.signal?.aborted) throw new Error("Export cancelled");
  };
  writeHyperFramesProject(project, projectDir, work, comp.id, { fps });
  const browser = await launchBrowser();
  try {
    const pageCount = Math.max(1, Math.min(Math.floor(opts.pages ?? EXPORT_PAGES) || 1, total));
    const pages: Page[] = [];
    for (let k = 0; k < pageCount; k++) pages.push(await openComposition(browser, work, comp.width, comp.height, scale));
    const frames = inOrder(total, pageCount, (i, k) => seekAndShoot(pages[k], i / fps));
    let i = 0;
    if (format === "png") {
      mkdirSync(out, { recursive: true });
      for await (const png of frames) {
        check();
        writeFileSync(join(out, `frame_${String(i).padStart(5, "0")}.png`), png);
        i++;
        opts.onProgress?.(i, total);
      }
      return;
    }
    mkdirSync(dirname(out), { recursive: true });
    const video = join(work, `video${extname(out)}`);
    const ff = spawn("ffmpeg", ffmpegArgs(format, fps, video), { stdio: ["pipe", "inherit", "pipe"] });
    let err = "";
    ff.stderr.on("data", (d) => (err += d));
    ff.stdin.on("error", () => undefined); // EPIPE if ffmpeg dies; reported through `done`
    const done = new Promise<void>((res, rej) => ff.on("close", (code) => (code === 0 ? res() : rej(new Error(`ffmpeg failed (${code}): ${err}`)))));
    done.catch(() => undefined); // awaited below, unless the export stops first
    try {
      for await (const png of frames) {
        check();
        if (!ff.stdin.write(png)) await Promise.race([new Promise((r) => ff.stdin.once("drain", r)), done]);
        i++;
        opts.onProgress?.(i, total);
      }
      ff.stdin.end();
      await done;
    } catch (e) {
      ff.kill("SIGKILL");
      await done.catch(() => undefined);
      throw e;
    }
    await placeVideo(job, video, false);
  } finally {
    await browser.close();
  }
}

/**
 * Fusion export: a folder with <comp>.comp (Fusion page: File › Import ›
 * Fusion Composition), <comp>.setting (paste into a node view), the images
 * it loads, and PNG sequences of the layers Fusion nodes can't express
 * (rendered by our renderer with every other layer hidden).
 */
export async function exportFusion(project: Project, projectDir: string, compId: string | undefined, opts: ExportOptions) {
  const comp = project.compositions.find((c) => c.id === (compId ?? project.activeCompId)) ?? project.compositions[0];
  const out = resolve(opts.out);
  mkdirSync(out, { recursive: true });
  const r = compileToFusion(project, { compId: comp.id, fps: opts.fps, width: opts.width, outDir: out });
  for (const { asset, path } of r.assets) {
    mkdirSync(dirname(join(out, path)), { recursive: true });
    copyFileSync(isAbsolute(asset.src) ? asset.src : join(projectDir, asset.src), join(out, path));
  }
  const total = Math.max(1, r.groups.reduce((n, g) => n + g.frames, 0));
  let done = 0;
  for (const g of r.groups) {
    // Same project, only this group's layers drawn (matte sources keep their state; parents still move them).
    const only = new Set(g.layerIds);
    const mattes = new Set(comp.layers.filter((l) => only.has(l.id) && l.matte).map((l) => l.matte!.layerId));
    const solo: Project = {
      ...project,
      compositions: project.compositions.map((c) =>
        c.id !== comp.id ? c : { ...c, background: null, layers: c.layers.map((l) => (only.has(l.id) || mattes.has(l.id) ? l : { ...l, visible: false })) },
      ),
    };
    const before = done;
    await exportDirect(solo, projectDir, comp.id, {
      format: "png",
      out: join(out, g.dir),
      fps: r.fps,
      width: r.width,
      engine: opts.engine,
      pages: opts.pages,
      signal: opts.signal,
      onProgress: (d) => opts.onProgress?.(before + d, total),
    });
    done += g.frames;
  }
  writeFileSync(join(out, `${r.fileName}.comp`), r.comp);
  writeFileSync(join(out, `${r.fileName}.setting`), r.setting);
  writeFileSync(
    join(out, "README.txt"),
    [
      `${project.name} / ${comp.name}: ${r.width}x${r.height}, ${r.fps} fps, ${r.frames} frames.`,
      "",
      "In DaVinci Resolve:",
      `  - Whole comp: put a Fusion Composition on the timeline (Effects Library › Toolbox › Effects › Fusion Composition), open it on the Fusion page, then File › Import › Fusion Composition and pick ${r.fileName}.comp.`,
      `  - Or open ${r.fileName}.setting in a text editor, copy everything and paste it into any Fusion node view, then connect the top Merge to MediaOut.`,
      "  Keep this folder where it is: the Loaders point at the images and PNG frames inside it.",
      "",
      ...(r.notes.length ? ["Notes:", ...r.notes.map((n) => `  - ${n}`)] : []),
      "",
    ].join("\n"),
  );
  opts.onProgress?.(total, total);
  return { out, frames: r.frames, notes: r.notes };
}

/** Audio layers of a comp (top level), as FFmpeg inputs (ED-14). */
export function audioInputs(project: Project, compId: string, projectDir: string): AudioInput[] {
  const comp = project.compositions.find((c) => c.id === compId);
  if (!comp) return [];
  const out: AudioInput[] = [];
  for (const l of comp.layers) {
    if (l.type !== "audio" || !l.visible) continue;
    const a = project.assets.find((x) => x.id === (l as AudioLayer).assetId);
    if (!a || a.src.startsWith("data:")) continue;
    const start = Math.max(0, l.inPoint);
    const end = Math.min(comp.duration, l.outPoint);
    if (end <= start) continue;
    out.push({ file: isAbsolute(a.src) ? a.src : join(projectDir, a.src), start, offset: Math.max(0, l.mediaOffset + (start - l.inPoint)), duration: end - start, volume: Math.max(0, valueAt((l as AudioLayer).volume, start)) / 100 });
  }
  return out;
}

/** ffprobe summary used by tests, the engine test and export checks. */
export async function probe(file: string): Promise<{ codec: string; profile?: string; pixFmt: string; width: number; height: number; frames: number; fps: string; hasAlpha: boolean }> {
  const out = await new Promise<string>((res, rej) => {
    const p = spawn("ffprobe", ["-v", "error", "-select_streams", "v:0", "-count_frames", "-show_entries", "stream=codec_name,profile,pix_fmt,width,height,nb_read_frames,r_frame_rate:stream_tags=alpha_mode", "-of", "json", file]);
    let s = "";
    p.stdout.on("data", (d) => (s += d));
    p.on("close", (c) => (c === 0 ? res(s) : rej(new Error("ffprobe failed"))));
  });
  const st = JSON.parse(out).streams[0];
  return {
    codec: st.codec_name,
    profile: st.profile,
    pixFmt: st.pix_fmt,
    width: st.width,
    height: st.height,
    frames: Number(st.nb_read_frames),
    fps: st.r_frame_rate,
    hasAlpha: /yuva|rgba|argb|bgra|gbrap|pal8/.test(st.pix_fmt) || st.tags?.alpha_mode === "1" || st.tags?.ALPHA_MODE === "1",
  };
}
