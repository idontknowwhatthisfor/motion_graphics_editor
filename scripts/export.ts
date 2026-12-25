/**
 * Export a project file.
 *   npm run export -- <project.json> [--format prores4444|mp4|png|webm|gif|fusion] [--out file]
 *                     [--fps 30] [--width 1920] [--comp <id>] [--resolve]
 *                     [--engine direct|screenshots|hyperframes] [--pages 2]
 * --resolve: the Resolve-ready preset (ProRes 4444, straight alpha, .mov).
 * --engine screenshots: a screenshot per frame, the slow way the direct
 *   exporter falls back to; --pages sets how many Chrome pages take them.
 * --engine hyperframes: compile and render with the pinned HyperFrames CLI
 *   (mov = ProRes 4444 with alpha) instead of the built-in direct exporter.
 */
import { readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parseProject } from "../src/core/project-io";
import { spawnSync } from "node:child_process";
import { exportDirect, hyperframesEnv, probe, ROOT, writeHyperFramesProject, type ExportFormat, EXPORT_EXT, EXPORT_FORMATS } from "./lib/node-export";

export const HYPERFRAMES_VERSION = "0.9.4";

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--"));
if (!file) {
  console.error("usage: npm run export -- <project.json> [--format prores4444|mp4|png|webm|gif|fusion] [--out path] [--fps n] [--width n] [--resolve]");
  process.exit(1);
}
const opt = (k: string) => {
  const i = args.indexOf(`--${k}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const project = parseProject(readFileSync(file, "utf8"));
const format = (args.includes("--resolve") ? "prores4444" : opt("format") ?? "prores4444") as ExportFormat;
if (!EXPORT_FORMATS.includes(format)) {
  console.error(`unknown format ${format}`);
  process.exit(2);
}
const ext = EXPORT_EXT[format];
const out = resolve(opt("out") ?? join(ROOT, "renders", basename(file).replace(/\.json$/, "") + ext));
if (opt("engine") === "hyperframes") {
  const dir = join(ROOT, ".cache", "hf-export");
  writeHyperFramesProject(project, dirname(resolve(file)), dir, opt("comp"));
  if (format === "gif" || format === "fusion") {
    console.error("GIF and Fusion export use the direct engine; drop --engine hyperframes");
    process.exit(2);
  }
  const hfFormat = format === "mp4" ? "mp4" : format === "png" ? "png-sequence" : format === "webm" ? "webm" : "mov";
  const args = ["--yes", `hyperframes@${HYPERFRAMES_VERSION}`, "render", "--format", hfFormat, "--quality", "delivery", "-o", out];
  if (opt("fps")) args.push("--fps", opt("fps")!);
  const r = spawnSync("npx", args, { cwd: dir, stdio: "inherit", env: hyperframesEnv() });
  if (r.status !== 0) process.exit(r.status ?? 1);
  if (format !== "png") console.log(await probe(out));
  process.exit(0);
}
let last = 0;
const r = await exportDirect(project, dirname(resolve(file)), opt("comp"), {
  format,
  out,
  fps: opt("fps") ? Number(opt("fps")) : undefined,
  width: opt("width") ? Number(opt("width")) : undefined,
  engine: opt("engine") === "screenshots" ? "screenshots" : "raw",
  pages: opt("pages") ? Number(opt("pages")) : undefined,
  onProgress: (d, t) => {
    const pct = Math.floor((d / t) * 100);
    if (pct >= last + 10) (last = pct), console.log(`${pct}% (${d}/${t})`);
  },
});
console.log(`Wrote ${r.out}`);
for (const n of r.notes ?? []) console.log(`  - ${n}`);
if (format !== "png" && format !== "fusion") console.log(await probe(r.out));
