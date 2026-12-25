/**
 * End-to-end smoke test of the editor in a real browser (Playwright).
 *   npm run e2e            -> screenshots in renders/e2e/
 * Starts its own Vite dev server on a free port.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "vite";
import { launchBrowser, ROOT } from "./lib/node-export";
import { serializeProject } from "../src/core/project-io";
import { lowerThirdProject } from "../src/core/samples";

const out = join(ROOT, "renders/e2e");
const trash = join(ROOT, ".cache/e2e-trash"); // instead of kp's real Trash
rmSync(trash, { recursive: true, force: true });
process.env.MGE_TRASH = trash;
mkdirSync(out, { recursive: true });
const server = await createServer({ configFile: join(ROOT, "vite.config.ts"), server: { port: 5199, strictPort: false }, logLevel: "error" });
await server.listen();
const url = server.resolvedUrls!.local[0];
const browser = await launchBrowser();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors: string[] = [];
page.on("pageerror", (e) => errors.push(String(e)));
// Chrome logs a refused save (409) as an error; the two-window checks cause those on purpose.
page.on("console", (m) => m.type() === "error" && !m.text().includes("409 (Conflict)") && errors.push(m.text()));
let failed = 0;
const check = (ok: boolean, msg: string) => {
  console.log(`${ok ? "PASS" : "FAIL"} ${msg}`);
  if (!ok) failed++;
};

// Work in our own project folder (the sample, saved as e2e-test) so the run
// never autosaves over or renames one of kp's projects.
for (const n of ["e2e-test", "e2e-renamed", "e2e-taken"]) rmSync(join(ROOT, "projects", n), { recursive: true, force: true });
for (const n of ["e2e-test", "e2e-taken"]) await fetch(`${url}api/project?name=${n}`, { method: "PUT", body: serializeProject(lowerThirdProject()) });
await page.addInitScript(() => localStorage.clear());
const listed = async () => (await (await fetch(`${url}api/projects`)).json()) as { name: string; modified: number }[];
const atStart = await listed();
await page.goto(url);

// startup: the project list, and nothing saved until a project is chosen
await page.waitForSelector("[data-testid=home] .card[data-project=e2e-test] .thumb-svg svg");
check((await page.locator(".app").count()) === 0, "the app starts on the project list, not in the editor");
check((await page.locator(".card[data-project=e2e-test] .thumb-svg [data-layer]").count()) >= 4, "project cards show a rendered thumbnail");
await page.waitForTimeout(6000); // longer than the 5 s autosave
check(JSON.stringify(await listed()) === JSON.stringify(atStart), "waiting on the project list saves nothing");
await page.locator(".home-search").fill("e2e-tak");
check((await page.locator(".card").count()) === 1, "search filters the project list");
await page.locator(".home-search").fill("");
await page.locator(".home-new-name").fill("e2e-taken");
await page.locator(".home-new button.primary").click();
await page.waitForTimeout(500);
check((await page.locator("[data-testid=home]").count()) === 1, "New project refuses a name that is taken");
await page.locator(".card[data-project=e2e-test]").click();
await page.waitForFunction(() => (document.querySelector(".pname-input") as HTMLInputElement)?.value === "e2e-test");
await page.waitForSelector("[data-testid=viewer] svg [data-layer]", { state: "attached" }); // opened at t = 0, where the sample is still transparent
const layers = await page.locator(".stage [data-layer]").count();
check(layers >= 4, `sample renders ${layers} layers`);
await page.screenshot({ path: join(out, "01-start.png") });

// select a layer by clicking its name in the timeline, expand it, open graph
await page.locator(".tl-row.layer .lname", { hasText: "Name" }).click();
check((await page.locator("[data-testid=inspector] .section-head").first().textContent())!.includes("Name"), "selecting a layer fills the inspector");
await page.locator(".tl-row.layer.sel .twisty").click();
await page.locator(".tl-row.prop .pname", { hasText: "Opacity" }).first().click();
check(await page.locator("[data-testid=graph-editor] .g-curve").isVisible(), "graph editor shows the opacity curve");
await page.screenshot({ path: join(out, "02-graph.png") });

// Playback quality: the picture is laid out smaller while playing, in the same place, and is at full size again when paused.
const stageBox = async () => {
  const [stage, frame] = await Promise.all([".stage", ".stage-frame"].map((s) => page.locator(s).boundingBox()));
  const width = await page.locator(".stage > svg").getAttribute("width");
  return { width: Number(width), fits: Math.abs(stage!.width - frame!.width) < 1.5 && Math.abs(stage!.height - frame!.height) < 1.5 && Math.abs(stage!.x - frame!.x) < 1.5 };
};
const still = await stageBox();
await page.locator("[data-testid=playback-quality]").selectOption("half");
await page.locator(".tl-toolbar button", { hasText: "▶" }).filter({ hasNotText: "|" }).click();
await page.waitForFunction(() => document.querySelector(".viewer-info")!.textContent!.includes("playing at half resolution"));
const half = await stageBox();
await page.locator(".tl-toolbar button", { hasText: "❚❚" }).click();
await page.waitForFunction(() => !document.querySelector(".viewer-info")!.textContent!.includes("resolution"));
const paused = await stageBox();
check(still.width === 1920 && still.fits && half.width < 960 && half.fits && paused.width === 1920 && paused.fits, `plays at half resolution in the same place (${still.width} px wide, ${Math.round(half.width)} while playing, then ${paused.width})`);
await page.locator("[data-testid=playback-quality]").selectOption("auto");

// draw a rectangle with the rectangle tool
const before = await page.locator(".tl-row.layer").count();
await page.keyboard.press("r");
const vb = (await page.locator(".stage-frame").boundingBox())!;
await page.mouse.move(vb.x + vb.width * 0.6, vb.y + vb.height * 0.15);
await page.mouse.down();
await page.mouse.move(vb.x + vb.width * 0.8, vb.y + vb.height * 0.35, { steps: 5 });
await page.mouse.up();
check((await page.locator(".tl-row.layer").count()) === before + 1, "rectangle tool adds a shape layer");

// move it with the select tool, then undo the move
const sel = await page.locator(".tl-row.layer.sel .lname").textContent();
await page.mouse.move(vb.x + vb.width * 0.7, vb.y + vb.height * 0.25);
await page.mouse.down();
await page.mouse.move(vb.x + vb.width * 0.5, vb.y + vb.height * 0.5, { steps: 8 });
await page.mouse.up();
const posAfter = await page.locator(".prow", { hasText: "Position" }).first().locator("input").first().inputValue();
await page.keyboard.press("Control+z");
const posUndo = await page.locator(".prow", { hasText: "Position" }).first().locator("input").first().inputValue();
check(posAfter !== posUndo, `drag moves "${sel}" and one undo restores it (${posAfter} -> ${posUndo})`);

// viewer handles: scale, rotate, snapping and the anchor tool; one undo each
const nums = async (label: string) => {
  const inputs = page.locator(".inspector .prow", { hasText: label }).first().locator("input.num");
  return (await inputs.evaluateAll((els) => els.map((e) => Number((e as HTMLInputElement).value)))) as number[];
};
const grab = async (handle: string) => {
  const b = (await page.locator(`[data-handle=${handle}]`).boundingBox())!;
  return [b.x + b.width / 2, b.y + b.height / 2] as [number, number];
};
const dragBy = async (from: [number, number], dx: number, dy: number, hold?: "Shift" | "Alt", shot?: string) => {
  if (hold) await page.keyboard.down(hold);
  await page.mouse.move(...from);
  await page.mouse.down();
  await page.mouse.move(from[0] + dx, from[1] + dy, { steps: 8 });
  if (shot) await page.screenshot({ path: join(out, shot) });
  await page.mouse.up();
  if (hold) await page.keyboard.up(hold);
};
const same = (a: number[], b: number[], tol = 0.2) => a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) <= tol);
const scale0 = await nums("Scale");
await dragBy(await grab("se"), 40, 25, "Alt");
const scale1 = await nums("Scale");
check(scale1[0] > 110 && scale1[1] > 110, `dragging a corner handle scales the layer (${scale0} -> ${scale1})`);
await page.keyboard.press("Control+z");
check(same(await nums("Scale"), scale0), "one undo restores the scale");
await dragBy(await grab("e"), 40, 30, "Alt");
const scaleE = await nums("Scale");
check(scaleE[0] > 110 && scaleE[1] === scale0[1], `a side handle scales one direction (${scaleE})`);
await page.keyboard.press("Control+z");
await dragBy(await grab("se"), 50, 10, "Shift");
const scaleS = await nums("Scale");
check(scaleS[0] > 101 && scaleS[0] === scaleS[1], `Shift keeps the proportions (${scaleS})`);
await page.keyboard.press("Control+z");

await dragBy(await grab("rotate"), 90, 60, "Shift", "02d-rotate-handle.png");
const rot = (await nums("Rotation"))[0];
check(rot > 0 && rot % 15 === 0, `the round handle rotates, in 15° steps with Shift (${rot}°)`);
const boxOf = () => page.locator(".tl-row.layer.sel").count().then(() => page.locator(".overlay polygon.ov-box").getAttribute("points"));
const corners = async () => (await boxOf())!.split(/[ ,]/).map(Number);

// anchor tool on the rotated layer: the anchor moves, the layer does not
const outline = await corners();
const anchor0 = await nums("Anchor");
await page.keyboard.press("y");
await dragBy(await grab("anchor"), 35, 20, "Alt", "02e-anchor-tool.png");
const anchor1 = await nums("Anchor");
check(!same(anchor0, anchor1) && same(await corners(), outline), `the anchor tool moves the anchor, not the layer (${anchor0} -> ${anchor1})`);
await page.keyboard.press("Control+z");
check(same(await nums("Anchor"), anchor0) && same(await corners(), outline), "one undo restores the anchor point");
await page.keyboard.press("v");
await page.keyboard.press("Control+z");
check((await nums("Rotation"))[0] === 0, "one undo restores the rotation");

// moving close to the frame centre snaps to it; Alt does not; a shaky click does nothing
const posStart = await nums("Position");
const perPx = 1920 / vb.width;
const toCentre: [number, number] = [(960 - posStart[0]) / perPx + 3, (540 - posStart[1]) / perPx + 3];
const body: [number, number] = [vb.x + posStart[0] / perPx + 6, vb.y + posStart[1] / perPx + 6];
await dragBy(body, ...toCentre, "Alt");
const free = await nums("Position");
await page.keyboard.press("Control+z");
await dragBy(body, ...toCentre, undefined, "02f-snapping.png");
const snapped = await nums("Position");
check(same(snapped, [960, 540], 0.11) && !same(free, [960, 540], 1), `moving near the centre snaps to it, Alt skips that (${snapped} / ${free})`);
check((await page.locator(".ov-snap").count()) === 0, "snap lines disappear after the drag");
await page.keyboard.press("Control+z");
await dragBy(body, 1, 1);
check(same(await nums("Position"), posStart, 0), "a click with a tiny wobble does not move the layer");

// an animated scale gets a keyframe at the playhead
const scaleRow = page.locator(".inspector .prow", { hasText: "Scale" }).first();
await page.keyboard.press("Home");
await scaleRow.locator(".stopwatch").click();
await page.keyboard.press("Shift+ArrowRight");
await page.locator(".tl-row.layer.sel .twisty").click(); // show its keyframes
const keysBefore = await page.locator(".tl-row.prop .kf").count();
await dragBy(await grab("se"), 30, 20, "Alt");
check((await page.locator(".tl-row.prop .kf").count()) === keysBefore + 1, "scaling an animated layer adds a keyframe at the playhead");
await page.keyboard.press("Control+z");
await page.keyboard.press("Control+z");
await page.locator(".tl-row.layer.sel .twisty").click();

// formulas: the box and handles sit on the drawn layer; dragging moves only what a formula leaves free
const setFormula = async (label: string, src: string) => {
  const r = page.locator(".inspector .prow", { hasText: label }).first();
  if (!(await page.locator(".inspector .expr textarea").count())) await r.locator(".expr-btn").click();
  await page.locator(".inspector .expr textarea").fill(src);
  await page.locator(".inspector .expr textarea").blur();
};
const drawn = async () => {
  const id = await page.locator(".stage [data-layer]").evaluateAll((els) => els[els.length - 1].getAttribute("data-layer"));
  return (await page.locator(`.stage [data-layer="${id}"]`).boundingBox())!;
};
const boxMatches = async () => {
  const [a, b] = [await drawn(), (await page.locator(".overlay polygon.ov-box").boundingBox())!];
  // Same centre; the box's own outline makes it a few px larger all round.
  return Math.abs(a.x + a.width / 2 - b.x - b.width / 2) < 1 && Math.abs(a.y + a.height / 2 - b.y - b.height / 2) < 1 && Math.abs(a.width - b.width) < 6 && Math.abs(a.height - b.height) < 6;
};
check(await boxMatches(), "the selection box sits on the drawn layer");
const plain = await drawn();
await setFormula("Position", "[500, 600]");
const placed = await drawn();
check(Math.abs(placed.x - plain.x) > 50 && (await boxMatches()), "and follows a layer that a formula positions");
await page.screenshot({ path: join(out, "02k-formula-box.png") });
await dragBy([placed.x + placed.width / 2 + 8, placed.y + placed.height / 2 + 8], 60, 30, "Alt");
const stayed = await drawn();
check(Math.abs(stayed.x - placed.x) < 1 && (await boxMatches()) && (await page.locator(".toast", { hasText: "formula sets this layer" }).count()) === 1 && same(await nums("Position"), posStart, 0), "dragging it explains why it stays, and changes nothing");
await setFormula("Position", "value + [100, 0]");
const offset = await drawn();
await dragBy([offset.x + offset.width / 2 + 8, offset.y + offset.height / 2 + 8], 60, 30, "Alt");
const movedTo = await drawn();
check(Math.abs(movedTo.x - offset.x - 60) < 2 && Math.abs(movedTo.y - offset.y - 30) < 2 && (await boxMatches()), "a formula built on the layer's own value still lets it be dragged");
for (let i = 0; i < 3; i++) await page.keyboard.press("Control+z");
check(same(await nums("Position"), posStart, 0) && Math.abs((await drawn()).x - plain.x) < 1, "undo puts it all back");

// curve panel: a throwaway layer with animated position, scale and crop
await page.keyboard.press("Home");
await page.keyboard.press("e");
await page.mouse.move(vb.x + vb.width * 0.2, vb.y + vb.height * 0.2);
await page.mouse.down();
await page.mouse.move(vb.x + vb.width * 0.4, vb.y + vb.height * 0.5, { steps: 4 });
await page.mouse.up();
await page.locator("[data-testid=add-crop]").click();
const row = (label: string) => page.locator(".inspector .prow", { hasText: label }).first();
const setNum = async (label: string, i: number, v: number) => {
  await row(label).locator("input.num").nth(i).fill(String(v));
  await row(label).locator("input.num").nth(i).press("Enter");
};
for (const l of ["Position", "Scale", "Left px"]) await row(l).locator(".stopwatch").click();
for (let i = 0; i < 6; i++) await page.keyboard.press("Shift+ArrowRight"); // 2 s at 30 fps
await setNum("Position", 0, 1400);
await setNum("Scale", 0, 160);
await setNum("Scale", 1, 160);
await setNum("Left px", 0, 200);
check((await page.locator(".stage mask path").count()) > 0, "an animated crop masks the layer");
await page.locator(".viewer-info").click();
await page.keyboard.press("Escape");
await page.locator(".tl-row.layer .lname", { hasText: "Ellipse" }).click();
if (await page.locator("[data-testid=graph-editor]").count()) await page.keyboard.press("Shift+C");
check((await page.locator("[data-testid=graph-editor]").count()) === 0, "Shift+C closes the curve panel");
await page.keyboard.press("Shift+C");
const shownCurves = () => page.locator("[data-curve-path]").evaluateAll((els) => els.map((e) => e.getAttribute("data-curve-path")!).sort());
check(JSON.stringify(await shownCurves()) === JSON.stringify(["crop.left|number", "transform.position|x", "transform.position|y", "transform.scale|xy"]), `Curves shows everything that is animated (${await shownCurves()})`);
const dot = async (key: string) => {
  const b = (await page.locator(`[data-key="${key}"]`).boundingBox())!;
  return [b.x + b.width / 2, b.y + b.height / 2] as [number, number];
};
const dotYs = await Promise.all(["transform.position|x#1", "transform.scale|xy#1", "crop.left|number#1"].map(async (k) => Math.round((await dot(k))[1])));
check(new Set(dotYs).size === 3, `similar curves do not hide each other (${dotYs})`);
const playheadX = (await page.locator(".tl-body .playhead").boundingBox())!.x;
check(Math.abs((await dot("transform.position|x#1"))[0] - playheadX) < 2, "curves line up with the timeline's playhead");
await page.screenshot({ path: join(out, "02g-curves.png") });

// one curve: drag a keyframe in value, then in time
await page.locator('[data-curve="transform.position|x"] .g-name').click();
check((await shownCurves()).join() === "transform.position|x", "clicking a name shows only that curve");
const pos0 = await nums("Position");
await dragBy(await dot("transform.position|x#1"), 0, 40);
const pos1 = await nums("Position");
check(pos1[0] < pos0[0] - 50 && pos1[1] === pos0[1], `dragging a point down lowers X only (${pos0} -> ${pos1})`);
await page.keyboard.press("Control+z");
check(same(await nums("Position"), pos0, 0), "one undo restores it");
const dotBefore = await dot("transform.position|x#1");
await dragBy(dotBefore, 60, 0, "Alt");
check(Math.abs((await dot("transform.position|x#1"))[0] - dotBefore[0] - 60) < 5 && (await page.locator('[data-key^="transform.position|x#"]').count()) === 2, "dragging a point sideways moves it in time");
await page.keyboard.press("Control+z");

// easing: the button, then a handle
const curveD = () => page.locator('[data-curve-path="transform.position|x"]').getAttribute("d");
await page.locator('[data-key="transform.position|x#0"]').click();
const straight = await curveD();
await page.locator("[data-ease-button=out]").click();
const eased = await curveD();
check(straight !== eased, "Ease out bends the curve");
const handle = (await page.locator("[data-ease='1']").first().boundingBox())!;
await dragBy([handle.x + handle.width / 2, handle.y + handle.height / 2], 40, -30);
check((await curveD()) !== eased, "dragging a handle reshapes the curve");

// double-click on the curve adds a keyframe without changing it; Delete removes it
const bent = await curveD();
const plot = (await page.locator(".g-plot").boundingBox())!;
const [ax, , bx] = [(await dot("transform.position|x#0"))[0], 0, (await dot("transform.position|x#1"))[0]];
const midX = (ax + bx) / 2;
const midY = await page.locator('[data-curve-path="transform.position|x"]').evaluate((p, x) => {
  const path = p as unknown as SVGPathElement;
  let [lo, hi] = [0, path.getTotalLength()];
  for (let i = 0; i < 40; i++) path.getPointAtLength((lo + hi) / 2).x < x ? (lo = (lo + hi) / 2) : (hi = (lo + hi) / 2);
  return path.getPointAtLength(lo).y;
}, midX - plot.x);
await page.mouse.dblclick(midX, plot.y + midY);
check((await page.locator('[data-key^="transform.position|x#"]').count()) === 3, "double-clicking the curve adds a keyframe");
const ys = (d: string | null) => [...(d ?? "").matchAll(/[ML]([\d.-]+) ([\d.-]+)/g)].map((m) => [Number(m[1]), Number(m[2])]);
const yAt = (d: string | null, x: number) => ys(d).reduce((a, b) => (Math.abs(b[0] - x) < Math.abs(a[0] - x) ? b : a))[1];
const after = await curveD();
check([0.2, 0.4, 0.6, 0.8].every((f) => { const x = ax - plot.x + (bx - ax) * f; return Math.abs(yAt(bent, x) - yAt(after, x)) < 6; }), "and keeps the shape of the curve");
await page.screenshot({ path: join(out, "02h-curve-edit.png") });
await page.keyboard.press("Delete");
check((await page.locator('[data-key^="transform.position|x#"]').count()) === 2, "Delete removes the selected keyframe, not the layer");

// box-select across curves, and scale as one curve
for (const c of ["transform.scale|xy", "crop.left|number"]) await page.locator(`[data-curve="${c}"] .g-dot`).click();
const [lx] = await dot("transform.scale|xy#1");
await dragBy([lx - 15, plot.y + 22], 30, plot.height - 26);
check((await page.locator(".g-kf.sel").count()) === 3, "dragging a box selects keyframes on several curves");
await page.locator('[data-curve="transform.scale|xy"] .g-name').click();
await dragBy(await dot("transform.scale|xy#1"), 0, 30);
const sc = await nums("Scale");
check(sc[0] < 155 && sc[0] === sc[1], `an even scale is dragged as one curve (${sc})`);
// a formula instead of keyframes: the panel draws what it produces
await row("Opacity").locator(".expr-btn").click();
await page.locator(".inspector .expr textarea").fill("easeOut(time, 0.5, 1.5, 0, 100) * easeOut(time, 3, 3.5, 1, 0.5)");
await page.locator(".inspector .expr textarea").blur();
await page.locator('[data-curve="transform.opacity|number"] .g-name').click();
const fd = ys(await page.locator('[data-formula-path="transform.opacity|number"]').getAttribute("d"));
const fy = (t: number) => fd.reduce((a, b) => (Math.abs(b[0] - t * 120) < Math.abs(a[0] - t * 120) ? b : a))[1];
check(fy(0) > fy(5) + 20 && fy(5) > fy(2) + 20 && Math.abs(fy(0) - fy(5) - (fy(5) - fy(2))) < 3, `a formula shows as a curve: 0, then 100, then 50 (${[fy(0), fy(2), fy(5)]})`);
check((await page.locator(".g-empty").count()) === 0 && (await page.locator(".g-hint", { hasText: "formula" }).count()) === 1, "and the panel says a formula drives it");
await page.screenshot({ path: join(out, "02i-formula-curve.png") });
const formulaD = () => page.locator('[data-formula-path="transform.opacity|number"]');
const ghost = page.locator('[data-ghost^="transform.opacity|number#"]');
const nGhosts = await ghost.count();
check(nGhosts >= 4 && nGhosts <= 10, `the formula curve has points to grab (${nGhosts})`);
await ghost.nth(2).click();
check((await formulaD().count()) === 1, "just clicking a point leaves the formula alone");
const g = (await ghost.nth(nGhosts - 1).boundingBox())!; // 50% from 3.5 s on
await dragBy([g.x + g.width / 2, g.y + g.height / 2], 0, 40, undefined, "02j-formula-drag.png");
check((await formulaD().count()) === 0 && (await page.locator('[data-key^="transform.opacity|number#"]').count()) === nGhosts, "dragging a point turns the formula into keyframes");
await page.keyboard.press("End");
const dragged = (await nums("Opacity"))[0];
check(dragged > 10 && dragged < 40, `and moves that point (50 -> ${dragged})`);
await page.keyboard.press("Control+z");
check((await formulaD().count()) === 1 && (await page.locator('[data-key^="transform.opacity"]').count()) === 0, "one undo brings the formula back");
await page.locator("[data-testid=convert-formula]").click();
const kd = ys(await page.locator('[data-curve-path="transform.opacity|number"]').getAttribute("d"));
check(fd.every(([x, y]) => Math.abs(kd.reduce((a, b) => (Math.abs(b[0] - x) < Math.abs(a[0] - x) ? b : a))[1] - y) < 12) && (await formulaD().count()) === 0, "To keyframes keeps the curve");
await page.keyboard.press("Control+z");
await page.mouse.dblclick(plot.x + 2.3 * 120, plot.y + fy(2.3));
check((await page.locator('[data-key^="transform.opacity|number#"]').count()) === nGhosts + 1, "double-clicking a formula curve converts it and adds a keyframe");
await page.keyboard.press("Control+z");
check((await formulaD().count()) === 1, "which is one undo too");
await page.locator(".tl-row.layer .lname", { hasText: "Ellipse" }).click();
await page.keyboard.press("Escape");
await page.locator(".tl-row.layer .lname", { hasText: "Ellipse" }).click();
await page.keyboard.press("Delete");
check((await page.locator(".tl-row.layer .lname", { hasText: "Ellipse" }).count()) === 0, "the test layer is gone");
await page.locator(".tl-row.layer .lname", { hasText: "Rectangle" }).click();
await page.keyboard.press("Home");

// keyframe via stopwatch + timeline scrub
await page.keyboard.press("Home");
await page.locator(".inspector .prow", { hasText: "Rotation" }).locator(".stopwatch").click();
check((await page.locator(".tl-row.prop .kf").count()) > 0, "stopwatch adds a keyframe");

// pen tool: three clicks + Enter
await page.keyboard.press("p");
for (const [fx, fy] of [[0.2, 0.2], [0.35, 0.1], [0.45, 0.3]]) await page.mouse.click(vb.x + vb.width * fx, vb.y + vb.height * fy);
await page.keyboard.press("Enter");
check((await page.locator(".tl-row.layer .lname", { hasText: "Pen path" }).count()) === 1, "pen tool creates a path layer");

// effects: add a blur to the new path layer (ED-11)
await page.locator("[data-testid=add-effect]").selectOption("blur");
check((await page.locator(".inspector .prow", { hasText: "Amount" }).count()) === 1 && (await page.locator(".viewer svg [filter]").count()) > 0, "adding a blur effect shows its controls and an SVG filter");

// expressions (ED-12) and repeaters (ED-09) on the path layer
await page.locator(".inspector .prow", { hasText: "Rotation" }).locator(".expr-btn").click();
await page.locator(".inspector .expr textarea").fill("wiggle(2, 15)");
await page.locator(".inspector .expr textarea").blur();
check((await page.locator(".inspector .expr-foot", { hasText: "=" }).count()) === 1 && (await page.locator(".inspector .expr-btn.on").count()) === 1, "an expression applies and shows its live value");
await page.locator(".inspector button", { hasText: "+ Repeater" }).click();
check((await page.locator(".inspector .prow", { hasText: "Copies" }).count()) === 1, "a repeater can be added from the Inspector");

// nested comps: precompose the selected layer (ED-02)
await page.keyboard.press("Control+Shift+c");
check((await page.locator(".tl-row.layer .lname", { hasText: "Pen path comp" }).count()) === 1 && (await page.locator(".inspector .section-head", { hasText: "Nested comp" }).count()) === 1, "precompose replaces the layer with a nested comp");
await page.screenshot({ path: join(out, "02b-effects-precomp.png") });

// brand kit (ED-15): apply the default kit, swatches appear on colour rows
await page.locator(".topbar button", { hasText: "Brand" }).click();
await page.locator("[data-testid=brand-dialog]").waitFor();
await page.locator(".modal button.primary").click();
await page.locator(".tl-row.layer .lname", { hasText: "Rectangle" }).first().click();
check((await page.locator(".inspector .swatch").count()) > 0, "a brand kit adds colour swatches to the Inspector");

// template fields (ED-16)
await page.locator(".topbar button", { hasText: "Template" }).click();
const tpl = page.locator("[data-testid=template-dialog]");
await tpl.locator("select").first().selectOption({ label: "Rectangle" });
await tpl.locator("select").nth(1).selectOption("fill.paint.color");
await tpl.locator("input[placeholder='Field name']").fill("Accent");
await tpl.locator("button", { hasText: "+ Field" }).click();
check((await tpl.locator("input[type=color]").count()) === 1, "a template field can be added and filled");
await page.locator(".modal-head button").click();

// composition settings: change fps
await page.keyboard.press("Control+k");
await page.locator(".modal label", { hasText: "Frame rate" }).locator("input").fill("25");
await page.locator(".modal button.primary").click();
check((await page.locator(".viewer-info").textContent())!.includes("25 fps"), "comp settings change the frame rate");

// importing a video with sound adds a linked audio layer; one without sound does not
const media = join(ROOT, ".cache/e2e-media");
mkdirSync(media, { recursive: true });
const ff = (...a: string[]) => spawnSync("ffmpeg", ["-v", "error", "-y", ...a]).status === 0;
const made =
  ff("-f", "lavfi", "-i", "color=c=blue:s=320x180:d=2:r=10", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-shortest", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", join(media, "with-sound.mp4")) &&
  ff("-f", "lavfi", "-i", "color=c=red:s=320x180:d=2:r=10", "-c:v", "libx264", "-pix_fmt", "yuv420p", join(media, "silent.mp4"));
check(made, "test videos made with FFmpeg");
const rowsNamed = (n: string) => page.locator(".tl-row.layer", { has: page.locator(".lname", { hasText: n }) });
await page.locator("input[type=file]").first().setInputFiles(join(media, "with-sound.mp4"));
await rowsNamed("with-sound.mp4 (sound)").waitFor({ timeout: 15_000 });
check((await rowsNamed("with-sound.mp4").locator("button.link.on").count()) === 2, "a video with sound imports as a linked video + sound pair");
await page.locator("input[type=file]").first().setInputFiles(join(media, "silent.mp4"));
await rowsNamed("silent.mp4").waitFor({ timeout: 15_000 });
await page.waitForTimeout(500);
check((await rowsNamed("silent.mp4").count()) === 1 && (await rowsNamed("silent.mp4").locator("button.link.on").count()) === 0, "a video without sound imports as one video layer");

// a clip longer than the comp stretches the comp to fit; one undo takes both back
const compDuration = async () => {
  await page.keyboard.press("Control+k");
  const v = Number(await page.locator(".modal label", { hasText: "Duration" }).locator("input").inputValue());
  await page.locator(".modal-head button").click();
  return v;
};
check(ff("-f", "lavfi", "-i", "color=c=green:s=64x36:d=40:r=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", join(media, "long.mp4")), "long test video made with FFmpeg");
const durBefore = await compDuration();
await page.locator("input[type=file]").first().setInputFiles(join(media, "long.mp4"));
await rowsNamed("long.mp4").waitFor({ timeout: 15_000 });
const durAfter = await compDuration();
check(durBefore < 40 && Math.abs(durAfter - 40) < 0.2, `importing a 40 s clip stretches the comp to fit (${durBefore} s -> ${durAfter} s)`);
await page.keyboard.press("Control+z");
await page.waitForTimeout(300);
check((await rowsNamed("long.mp4").count()) === 0 && (await compDuration()) === durBefore, "one undo removes the clip and restores the comp length");
await rowsNamed("with-sound.mp4 (sound)").locator("button.link.on").click();
check((await rowsNamed("with-sound.mp4").locator("button.link.on").count()) === 0, "the link icon unlinks the pair");
await page.keyboard.press("Control+z");
check((await rowsNamed("with-sound.mp4").locator("button.link.on").count()) === 2, "undo relinks them");
await rowsNamed("silent.mp4").locator(".lname").click();
await rowsNamed("with-sound.mp4 (sound)").locator(".lname").click({ modifiers: ["Shift"] });
await rowsNamed("silent.mp4").locator("button.link").click();
check((await rowsNamed("silent.mp4").locator("button.link.on").count()) === 1, "the grey link icon links the selected layers");

// save to the local project store
await page.locator(".viewer").click({ position: { x: 5, y: 5 } });
await page.keyboard.press("Control+s");
await page.waitForTimeout(800);
const saved = await (await fetch(`${url}api/project?name=e2e-test`)).json();
check(saved.format === "mge-project" && saved.compositions[0].fps === 25, "project saves to projects/e2e-test/project.json");

// Fusion export from the dialog: a .comp/.setting folder, with the flattened layers listed
await page.locator(".topbar button.primary", { hasText: "Export" }).click();
await page.locator(".modal select").selectOption("fusion");
await page.locator(".modal label", { hasText: "Frame rate" }).locator("input").fill("5"); // few frames to render
await page.locator(".modal label", { hasText: "Width" }).locator("input").fill("480");
await page.locator(".modal-foot button.primary", { hasText: "Export" }).click();
await page.locator("[data-testid=export-notes]").waitFor({ timeout: 180_000 });
const fusionOut = (await page.locator(".modal .small", { hasText: "Saved to" }).innerText()).replace(/^Saved to\s*/, "").replace(/\s*Show in Finder$/, "").trim();
const fusionFiles = existsSync(fusionOut) ? readdirSync(fusionOut) : [];
check(fusionFiles.some((f) => f.endsWith(".comp")) && fusionFiles.some((f) => f.endsWith(".setting")) && fusionFiles.includes("README.txt"), `Fusion export writes .comp, .setting and README (${fusionFiles.join(", ")})`);
const notesText = await page.locator("[data-testid=export-notes]").innerText();
check(/rendered to PNG frames because of/.test(notesText), "the export dialog lists the flattened layers");
const comp = existsSync(fusionOut) ? readFileSync(join(fusionOut, fusionFiles.find((f) => f.endsWith(".comp"))!), "utf8") : "";
check(/MediaOut1 = MediaOut/.test(comp) && /Width = Input \{ Value = 480 \}/.test(comp), "the .comp has a MediaOut and the chosen export size");
await page.screenshot({ path: join(out, "02c-fusion-export.png") });
rmSync(fusionOut, { recursive: true, force: true });
await page.locator(".modal-head button").click();

// rename: typing slower than the 5 s autosave must not create a folder per keystroke
await page.keyboard.press("Control+k");
await page.locator(".modal label", { hasText: "Frame rate" }).locator("input").fill("30");
await page.locator(".modal button.primary").click(); // unsaved change, so the autosave is due
const nameBox = page.locator(".pname-input");
await nameBox.fill("");
await nameBox.pressSequentially("e2e-renamed", { delay: 600 });
await nameBox.press("Enter");
await page.waitForTimeout(800);
const partial = readdirSync(join(ROOT, "projects")).filter((n) => "e2e-renamed".startsWith(n) && n !== "e2e-renamed");
check(partial.length === 0, `typing a name leaves no half-typed folders${partial.length ? ": " + partial.join(", ") : ""}`);
check(!existsSync(join(ROOT, "projects/e2e-test")) && existsSync(join(ROOT, "projects/e2e-renamed/versions")), "Enter moves the folder, versions included");
await nameBox.fill("e2e-taken");
await nameBox.press("Enter");
await page.waitForTimeout(500);
check((await nameBox.inputValue()) === "e2e-renamed" && existsSync(join(ROOT, "projects/e2e-renamed/project.json")), "renaming to a taken name is refused");

// Projects returns to the list, which now leads with this project
await page.locator(".topbar button", { hasText: "Projects" }).click();
await page.waitForSelector("[data-testid=home] .card");
check((await page.locator(".card").first().getAttribute("data-project")) === "e2e-renamed" && (await page.locator(".card .badge").count()) === 1,
  "Projects goes back to the list with this project first, marked Last opened");
// Move to Trash: asks first, moves the whole folder, touches nothing else
const others = (await listed()).map((p) => p.name).filter((n) => n !== "e2e-renamed").sort();
const bin = page.locator(".card-wrap", { has: page.locator(".card[data-project=e2e-renamed]") }).locator(".card-trash");
await bin.click();
check((await page.locator("[data-testid=trash-dialog]").innerText()).includes("e2e-renamed"), "the bin asks first and names the project");
await page.screenshot({ path: join(out, "04-trash.png") });
await page.keyboard.press("Escape");
check((await page.locator("[data-testid=trash-dialog]").count()) === 0 && existsSync(join(ROOT, "projects/e2e-renamed/project.json")), "Escape keeps the project");
await bin.click();
await page.locator(".modal button.danger").click();
await page.locator(".card[data-project=e2e-renamed]").waitFor({ state: "detached" });
check(!existsSync(join(ROOT, "projects/e2e-renamed")) && existsSync(join(trash, "e2e-renamed/project.json")) && existsSync(join(trash, "e2e-renamed/versions")), "Move to Trash moves the folder, versions included");
check(JSON.stringify((await listed()).map((p) => p.name).sort()) === JSON.stringify(others), "every other project is still there");
const del = async (q: string) => (await fetch(`${url}api/project${q}`, { method: "DELETE" })).status;
check((await Promise.all(["", "?name=", "?name=..", "?name=.e2e-taken", "?name=e2e-taken%2F..", "?name=nope-nope"].map(del))).every((s) => s === 404) && existsSync(join(ROOT, "projects/e2e-taken")), "odd or missing names are refused");
await page.waitForTimeout(5500); // longer than the autosave
check(!existsSync(join(ROOT, "projects/e2e-renamed")), "autosave does not bring it back");

// a folder named in Finder, with an accent, opened in two windows at once
const cafe = join(ROOT, "projects", "e2e Café");
const cafeFile = join(cafe, "project.json");
const copies = () => readdirSync(join(ROOT, "projects")).filter((n) => n.startsWith("e2e Caf") && n.normalize("NFC") !== "e2e Café");
for (const n of [...copies(), "e2e Café"]) rmSync(join(ROOT, "projects", n), { recursive: true, force: true });
mkdirSync(join(cafe, "assets"), { recursive: true });
writeFileSync(join(cafe, "assets/keep.txt"), "media");
writeFileSync(cafeFile, serializeProject(lowerThirdProject()));
const inFile = (f: string) => JSON.parse(readFileSync(f, "utf8")).compositions[0].layers.length as number;
const base = inFile(cafeFile);
const tab = await browser.newPage({ viewport: { width: 1440, height: 900 } });
tab.on("pageerror", (e) => errors.push(String(e)));
for (const p of [page, tab]) {
  await p.goto(url);
  await p.locator(".card", { hasText: "e2e Café" }).click();
  await p.waitForSelector(".tl-row.layer");
}
check(true, "a project with an accent in its folder name opens");
const addNull = (p: typeof page) => p.locator(".topbar select").nth(1).selectOption("null");
const save = async (p: typeof page) => {
  await p.keyboard.press("Control+s");
  await p.waitForTimeout(500);
};
await addNull(page);
await save(page);
await addNull(page);
await save(page);
check(inFile(cafeFile) === base + 2 && copies().length === 0, "and saves to its own folder, again and again");
const dialog = tab.locator("[data-testid=conflict-dialog]");
await tab.evaluate(() => void window.dispatchEvent(new Event("focus")));
await tab.waitForTimeout(500);
check((await tab.locator(".tl-row.layer").count()) === base + 2, "a window with nothing unsaved shows the newer copy when you return to it");
await addNull(page);
await save(page);
await addNull(tab);
await addNull(tab);
await save(tab);
check((await dialog.count()) === 1 && inFile(cafeFile) === base + 3, "a window with older work cannot overwrite the project; it asks");
await tab.screenshot({ path: join(out, "05-conflict.png") });
await tab.waitForTimeout(5500);
check(inFile(cafeFile) === base + 3, "autosave waits for the answer too");
await dialog.locator("button", { hasText: "Keep both" }).click();
await dialog.waitFor({ state: "detached" });
const copy = copies();
check(copy.length === 1 && inFile(cafeFile) === base + 3 && inFile(join(ROOT, "projects", copy[0], "project.json")) === base + 4 && existsSync(join(ROOT, "projects", copy[0], "assets/keep.txt")), `Keep both saves the second version, media included, as "${copy}"`);
// the other two answers
await tab.goto(url);
await tab.locator(".card", { hasText: "e2e Café" }).click();
await tab.waitForSelector(".tl-row.layer");
await addNull(page);
await save(page);
await addNull(tab);
await addNull(tab);
await save(tab);
// Slow to load: an edit made before the other version is there would be lost, so the question has to stay up.
await tab.route("**/api/project?name=*", async (r) => {
  if (r.request().method() === "GET") await new Promise((ok) => setTimeout(ok, 700));
  await r.continue();
});
await dialog.locator("button", { hasText: "Use the other version" }).click();
await tab.waitForTimeout(300);
const stillAsking = (await dialog.count()) === 1;
await dialog.waitFor({ state: "detached" });
await tab.unroute("**/api/project?name=*");
check(stillAsking && (await tab.locator(".tl-row.layer").count()) === base + 4 && inFile(cafeFile) === base + 4, "Use the other version loads it, and the question stays until it is there");
const versionsBefore = readdirSync(join(cafe, "versions")).length;
await addNull(tab);
await save(tab);
await addNull(page);
await addNull(page);
await save(page);
await page.locator("[data-testid=conflict-dialog] button", { hasText: "Replace" }).click();
await page.locator("[data-testid=conflict-dialog]").waitFor({ state: "detached" });
const kept = readdirSync(join(cafe, "versions")).map((v) => inFile(join(cafe, "versions", v)));
check(inFile(cafeFile) === base + 6 && kept.length > versionsBefore && kept.includes(base + 5), "Replace it with mine does, and keeps the other version in the history");
await tab.close();
for (const n of [...copies(), "e2e Café", "e2e-renamed", "e2e-taken"]) rmSync(join(ROOT, "projects", n), { recursive: true, force: true });
rmSync(trash, { recursive: true, force: true });

await page.screenshot({ path: join(out, "03-edited.png") });
check(errors.length === 0, `no browser errors${errors.length ? ": " + errors.join(" | ") : ""}`);
await browser.close();
await server.close();
rmSync(join(ROOT, "projects/e2e-test"), { recursive: true, force: true });
console.log(failed ? `${failed} check(s) failed` : "All checks passed. Screenshots in renders/e2e/");
process.exit(failed ? 1 : 0);
