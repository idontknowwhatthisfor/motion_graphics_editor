/**
 * Frame checks for Claude (CL-05): renders frames with the SAME compiled
 * HyperFrames page the exporter uses, in a warm headless Chrome.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Browser, Page } from "playwright";
import type { FrameServer } from "../scripts/lib/frame-server";
import { launchBrowser, openComposition, ROOT, seekAndShoot, serveComposition } from "../scripts/lib/node-export";
import type { Composition, Project } from "../src/core/types";

/**
 * One render at a time. Renders used to share one output folder, so calls made
 * together overwrote each other's page and came back showing another comp.
 * Now each call gets its own folder (other MCP server processes may render at
 * the same time) and calls in this process queue, which also caps memory.
 */
let queue: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.catch(() => undefined);
  return run;
}
function workDir() {
  const dir = join(ROOT, ".cache", "mcp-frames", randomUUID());
  mkdirSync(dir, { recursive: true });
  return dir;
}

let browser: Browser | null = null;
let idleTimer: ReturnType<typeof setTimeout> | undefined;

async function getBrowser() {
  clearTimeout(idleTimer);
  // Close Chrome after 2 idle minutes: memory matters on an 8 GB Mac.
  idleTimer = setTimeout(() => {
    browser?.close().catch(() => undefined);
    browser = null;
  }, 120_000);
  idleTimer.unref?.(); // never keep a script alive just to close Chrome later
  if (!browser || !browser.isConnected()) browser = await launchBrowser();
  return browser;
}

/** Run `fn` on a page showing the composition, in the warm Chrome, and clean up after it. */
async function withPage<T>(project: Project, projectDir: string, comp: Composition, scale: number, fn: (page: Page, b: Browser) => Promise<T>): Promise<T> {
  const dir = workDir();
  let server: FrameServer | null = null;
  let page: Page | null = null;
  try {
    server = await serveComposition(project, projectDir, dir, comp.id, comp.fps);
    const b = await getBrowser();
    page = await openComposition(b, server.page, comp.width, comp.height, scale);
    return await fn(page, b);
  } finally {
    await page?.context().close();
    server?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

export type FrameBackground = "checker" | "transparent" | string;

/** Render frames at the given times. Returns PNG buffers. */
export function renderFrames(project: Project, projectDir: string, compId: string, times: number[], scale: number, background: FrameBackground = "checker"): Promise<Buffer[]> {
  return serial(() => renderFramesNow(project, projectDir, compId, times, scale, background));
}
async function renderFramesNow(project: Project, projectDir: string, compId: string, times: number[], scale: number, background: FrameBackground): Promise<Buffer[]> {
  const comp = project.compositions.find((c) => c.id === compId);
  if (!comp) throw new Error(`Composition not found: ${compId}`);
  return withPage(project, projectDir, comp, scale, async (page) => {
    if (background !== "transparent") {
      const css =
        background === "checker"
          ? "background-color:#9ca3af;background-image:linear-gradient(45deg,#6b7280 25%,transparent 25%),linear-gradient(-45deg,#6b7280 25%,transparent 25%),linear-gradient(45deg,transparent 75%,#6b7280 75%),linear-gradient(-45deg,transparent 75%,#6b7280 75%);background-size:40px 40px;background-position:0 0,0 20px,20px -20px,-20px 0"
          : `background:${background.replace(/[^#a-zA-Z0-9(),.% ]/g, "")}`;
      await page.evaluate((c) => document.getElementById("root")!.setAttribute("style", c), css);
    }
    const out: Buffer[] = [];
    for (const t of times) out.push(await seekAndShoot(page, Math.max(0, Math.min(comp.duration - 1 / comp.fps, t))));
    return out;
  });
}

export interface LayerMeasure {
  layerId: string;
  /** Box of what is drawn, in composition pixels, at `time` (null when nothing is drawn then). */
  bounds: { x: number; y: number; width: number; height: number } | null;
  /** Box in the layer's own coordinates (before its transform), e.g. text width at scale 100%. */
  localBounds: { x: number; y: number; width: number; height: number } | null;
  /** Text layers: the laid-out size of each line (ignores animators) and the font in use. */
  text?: { lines: { text: string; width: number }[]; width: number; height: number; font: FontCheck };
}

/** Measure layers as the exporter draws them (same compiled page, same Chrome). */
export function measureLayers(project: Project, projectDir: string, compId: string, time: number, layerIds: string[]): Promise<LayerMeasure[]> {
  return serial(async () => {
    const comp = project.compositions.find((c) => c.id === compId);
    if (!comp) throw new Error(`Composition not found: ${compId}`);
    return withPage(project, projectDir, comp, 1, async (page, b) => {
      // tsx compiles named helpers to __name(...) calls, which the page does not define.
      await page.evaluate("globalThis.__name ??= (f) => f");
      await page.evaluate((t) => (window as unknown as { __mgeSeek: (t: number) => void }).__mgeSeek(t), Math.max(0, Math.min(comp.duration - 1 / comp.fps, time)));
      const texts = Object.fromEntries(
        comp.layers
          .filter((l) => layerIds.includes(l.id) && l.type === "text")
          .map((l) => {
            const s = (l as Extract<typeof l, { type: "text" }>).style;
            const size = typeof s.size.value === "number" ? s.size.value : 96;
            return [l.id, { text: (l as { text: string }).text, family: s.family, weight: s.weight, italic: s.italic, size, tracking: s.tracking.value, lineHeight: s.lineHeight }];
          }),
      );
      const boxes = await page.evaluate(
        ({ ids, texts }) => {
          const root = document.getElementById("root")!.getBoundingClientRect();
          const r = (n: number) => Math.round(n * 10) / 10;
          const ctx = document.createElement("canvas").getContext("2d")!;
          return ids.map((id) => {
            const el = document.querySelector(`[data-content="${CSS.escape(id)}"]`) as SVGGraphicsElement | null;
            let bounds = null;
            let localBounds = null;
            if (el) {
              const c = el.getBoundingClientRect();
              if (c.width > 0 || c.height > 0) bounds = { x: r(c.left - root.left), y: r(c.top - root.top), width: r(c.width), height: r(c.height) };
              const bb = el.getBBox();
              if (bb.width > 0 || bb.height > 0) localBounds = { x: r(bb.x), y: r(bb.y), width: r(bb.width), height: r(bb.height) };
            }
            const t = texts[id];
            if (!t) return { layerId: id, bounds, localBounds };
            ctx.font = `${t.italic ? "italic " : ""}${t.weight} ${t.size}px ${t.family}, sans-serif`;
            const lines = t.text.split("\n").map((ln) => {
              const chars = Array.from(ln).length;
              return { text: ln, width: r(ctx.measureText(ln).width + Math.max(0, chars - 1) * t.tracking) };
            });
            return { layerId: id, bounds, localBounds, text: { lines, width: Math.max(0, ...lines.map((l) => l.width)), height: r(lines.length * t.size * t.lineHeight) } };
          });
        },
        { ids: layerIds, texts },
      );
      const fonts = await checkFontsIn(b, [...new Set(Object.values(texts).map((t) => t.family))]);
      return boxes.map((x) => (x.text ? { ...x, text: { ...x.text, font: fonts.find((f) => f.family === texts[x.layerId].family)! } } : x)) as LayerMeasure[];
    });
  });
}

export interface FontCheck {
  /** The family list as written on the layer. */
  family: string;
  /** False when none of the named fonts is installed (the text falls back to a sans-serif). */
  available: boolean;
  /** The font that is actually drawn. */
  uses: string;
}

let installed: { at: number; families: string[] } | null = null;
/** Installed font families (Chrome's Local Font Access, cached for 5 minutes). */
async function installedFamilies(b: Browser): Promise<string[]> {
  if (installed && Date.now() - installed.at < 300_000) return installed.families;
  const dir = workDir();
  const ctx = await b.newContext();
  try {
    await ctx.grantPermissions(["local-fonts"]);
    const page = await ctx.newPage();
    writeFileSync(join(dir, "fonts.html"), "<!doctype html><title>fonts</title>");
    await page.goto(pathToFileURL(join(dir, "fonts.html")).href);
    const families = await page.evaluate(async () => {
      const fonts = await (window as unknown as { queryLocalFonts: () => Promise<{ family: string }[]> }).queryLocalFonts();
      return [...new Set(fonts.map((f) => f.family))].sort((a, z) => a.localeCompare(z));
    });
    installed = { at: Date.now(), families };
    return families;
  } finally {
    await ctx.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const GENERIC = /^(serif|sans-serif|monospace|cursive|fantasy|system-ui|ui-sans-serif|ui-serif|ui-monospace|ui-rounded|-apple-system)$/i;
async function checkFontsIn(b: Browser, familyLists: string[]): Promise<FontCheck[]> {
  if (!familyLists.length) return [];
  const have = new Set((await installedFamilies(b)).map((f) => f.toLowerCase()));
  return familyLists.map((family) => {
    const names = family.split(",").map((s) => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
    const first = names.find((n) => GENERIC.test(n) || have.has(n.toLowerCase()));
    return { family, available: !!first && first.toLowerCase() === names[0]?.toLowerCase(), uses: first ?? "sans-serif" };
  });
}

/** Which of these font-family lists are installed, plus every installed family. */
export function checkFonts(familyLists: string[]): Promise<{ checks: FontCheck[]; installed: string[] }> {
  return serial(async () => {
    const b = await getBrowser();
    return { checks: await checkFontsIn(b, familyLists), installed: await installedFamilies(b) };
  });
}

/** Lay out frames in a labelled grid and return one PNG. */
export function contactSheet(frames: Buffer[], labels: string[], cellW: number, cellH: number): Promise<Buffer> {
  return serial(() => contactSheetNow(frames, labels, cellW, cellH));
}
async function contactSheetNow(frames: Buffer[], labels: string[], cellW: number, cellH: number): Promise<Buffer> {
  const cols = Math.ceil(Math.sqrt(frames.length));
  const rows = Math.ceil(frames.length / cols);
  const b = await getBrowser();
  const ctx = await b.newContext({ viewport: { width: cols * (cellW + 8) + 8, height: rows * (cellH + 28) + 8 } });
  const page = await ctx.newPage();
  const cells = frames
    .map((f, i) => `<figure><img src="data:image/png;base64,${f.toString("base64")}" width="${cellW}" height="${cellH}"><figcaption>${labels[i]}</figcaption></figure>`)
    .join("");
  await page.setContent(
    `<style>body{margin:0;padding:4px;background:#111;display:grid;grid-template-columns:repeat(${cols},${cellW + 8}px);font:12px system-ui;color:#ddd}figure{margin:4px}img{display:block}figcaption{padding:2px 0}</style>${cells}`,
  );
  await page.evaluate(() => Promise.all(Array.from(document.images).map((i) => i.decode())));
  const png = await page.screenshot({ type: "png", fullPage: true });
  await ctx.close();
  return png;
}

export async function closeFrames() {
  clearTimeout(idleTimer);
  await browser?.close().catch(() => undefined);
  browser = null;
}
