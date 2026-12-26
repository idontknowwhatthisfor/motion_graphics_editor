# Motion Graphics Editor — notes for Claude Code

Personal motion graphics editor for kp's Mac (M1 Air, 8 GB). The PRD is
`PRD Motion Graphics Editor with Claude Integration.md` in this folder; read
it before changing scope. kp does not read the code, so every change must be
proven with the checks below.

## Architecture (one rule: everything goes through the Command API)

```
UI (React, src/ui) ──┐
MCP server (mcp/) ───┼─> Command API (src/core/commands.ts) ─> Editor (src/core/editor.ts)
scripts/tests ───────┘        plain-JSON commands                undo/redo, change sets, audit log
                                                                   │
                     JSON project (src/core/types.ts) <────────────┘
                                   │
            evaluateComposition (src/core/evaluate.ts)  -> ResolvedScene (plain values, world matrices)
                                   │
            SvgRenderer (src/render/renderer.ts)  <- the ONLY renderer: editor preview,
                                   │                   frame checks and export all use it
            compileToHyperFrames (src/compiler/hyperframes.ts) -> index.html + GSAP timeline
                                   │
            export: direct, raw pixels from Chrome into FFmpeg (scripts/lib/node-export.ts), or HyperFrames CLI (pinned 0.9.4)
```

- **Project format** (`src/core/types.ts`): versioned JSON. Times are in
  SECONDS, never frames (so fps changes never move keyframes). `layers[0]` is
  the top layer. Animatable values are `Prop { value, keyframes? }`; easing on
  a keyframe applies to the segment after it, and is always linear, hold or a
  cubic-bezier (so the graph editor can edit it).
- **Property paths** (`src/core/props.ts`): `transform.position`,
  `fill.paint.color`, `geometry.<id|index>.size`, `animators.<id>.selector.start`,
  `masks.<id>.path`, `style.size`, `trim.end`… Used by the UI, commands and MCP.
- **Commands** (`src/core/commands.ts`): pure reducers on an Immer draft. A
  dispatch of several commands is atomic. Add new edit types here, never by
  mutating the project elsewhere.
- **Undo and change sets** (`src/core/editor.ts`, `src/core/revert.ts`): each
  step stores immutable before/after snapshots; undo and reject use an
  id-based `transfer()` so edits do not have to be undone in LIFO order
  (Claude's change set can stay pending while kp keeps editing). Do NOT switch
  to Immer index patches: test "undoing my earlier edit while Claude's layers
  sit above it" covers why.
- **Claude's edits**: dispatch with `{ source: "claude" }`. They land in an
  open change set (auto-created), then `finishChangeSet` → pending review →
  `keepChangeSet` (one undo step) or `rejectChangeSet`. Read-only mode blocks
  Claude; Claude can never change the permission mode.
- **Renderer**: SVG + a tiny keyed vdom (`src/render/vdom.ts`). Text with
  animators is laid out per character with canvas `measureText`. Track mattes
  and masks are SVG masks. Trim paths use `pathLength=100` dashes (stroke only).
  Boolean ops (subtract/intersect) apply to the fill.
- **Compiler**: one `.clip` stage element; a GSAP tween of a proxy object's
  `t` whose setter redraws the frame (deterministic seek, no onUpdate). The
  runtime is `src/compiler/runtime.generated.js` (built by
  `npm run build:runtime`, gitignored).
- **Local server** (`scripts/vite-project-store.ts`, Vite middleware, 127.0.0.1
  only): projects in `projects/<name>/project.json` (atomic writes), versions
  every 2 min in `versions/`, imported media in `assets/`, export jobs with
  progress and cancel.

## Claude connection (MCP)

```
Claude Code / Claude app ──stdio──> mcp/server.ts ──ws agent──> bridge (scripts/bridge.ts, in the Vite dev server)
                                                                 ──ws editor──> browser tab (src/ui/bridge-client.ts)
                                                                                   └─> Editor.dispatch(source "claude")
```

- `mcp/tools.ts`: the 25 tools (inspect, look, change sets, build, arrange,
  batch, deliver) + 4 resources + server instructions. Tools only use an
  `EditorPort` (`mcp/port.ts`): `LocalPort` in tests, `BridgePort` for real.
- The bridge token is regenerated on every `npm run dev` and written to
  `.cache/bridge.json` (mode 600). The editor gets it same-origin from
  `/api/bridge-info`; `/api` and `/projects` refuse non-localhost Host headers.
- `render_frame` / `render_contact_sheet` (`mcp/frames.ts`) compile the
  project and screenshot it in a warm headless Chrome that closes after 2
  idle minutes (memory on the 8 GB Mac).
- Exports from Claude wait for an approval dialog in the editor. Stop in the
  Claude panel finishes the open change set and refuses Claude edits until
  Resume. Claude can never change the permission mode or add assets.
- Protocol: SDK 1.32.1, protocol 2025-11-25 (newest the SDK supports). The
  PRD names 2026-07-28; upgrade the SDK when Claude apps require it. All
  protocol code is in `mcp/server.ts` + the SDK.
- `npm run mcp:setup` registers the server with Claude Code (user scope) and
  the Claude desktop app config (backs it up first).

## Checks to run before every commit

```
npm run build:runtime   # after touching src/core, src/render or src/compiler
npm run typecheck
npm test                # Vitest: easing, interpolation, commands, undo, change sets, compiler
npm run e2e             # Playwright drives the real editor; screenshots in renders/e2e/
npm run e2e:mcp         # real stdio MCP server + bridge + editor: edits, review, stop, approved export
npm run e2e:app         # the Electron app: menus, Finder opens, project adoption, export, save on close
                        # (Linux container: NODE_OPTIONS= xvfb-run -a npx tsx scripts/e2e-electron.ts)
npm run engine-test     # slow (~3 min): ProRes 4444 alpha renders + ffprobe + keyframe edit check
```

Browser: always Google Chrome via `chromePath()` in
`scripts/lib/node-export.ts` (Playwright gets it as executablePath, HyperFrames
via HYPERFRAMES_BROWSER_PATH). kp chose Chrome over Chromium; do not add
Chromium downloads. The cloud container has no Chrome and falls back to
/opt/pw-browsers/chromium there only.

## Status (Milestone 1, browser window)

Done: JSON format, Command API, unlimited undo, change sets with id-based
reject, audit log, evaluator (parenting, bezier easing, motion paths), SVG
renderer (shape/text/image/solid/null, blend modes, masks, track mattes,
gradients, trim paths, boolean ops, per-character text animators), HyperFrames
compiler, engine test, direct exporter (ProRes 4444 alpha, MP4, PNG), editor
UI (viewer with move/pen/rect/ellipse/text tools and motion-path handles,
timeline with scrub/trim/split/snapping/markers/keyframe drag, graph editor,
inspector, comp settings with resize modes, import SVG/PNG/JPG + reference
video, autosave + version history, export dialog with Resolve preset).

Also done: local MCP server, bridge, setup command, connection status,
current action, Stop, change-set review, export approval (CL-01..CL-08).

## Status (Milestone 2, P1; kp asked for it before Gate 1)

Batch 1 done: effects stack (ED-11: blur, glow, drop shadow, colour
correction, gradient overlay; `layer.effects`, commands effect.add/update/
remove, paths `effects.<id>.<param>`, rendered as one SVG filter per layer in
renderer.ts `effectFilter`), nested comps (ED-02: `precomp` layer with compId
+ timeOffset, `comp.precompose`, loop checks via `compContains`, child ids are
prefixed `<layerId>__`, compiler ships every nested comp), WebM VP9 alpha and
GIF export (ED-20). Tests in tests/m2.test.ts.

Batch 2 done: Electron Mac app (ED-26). electron/main.ts runs its own
127.0.0.1:5199 server with the same store middleware (createStoreMiddleware in
scripts/vite-project-store.ts) and Claude bridge, serves dist/, and owns the
native menus (ids map to menuCommand() in src/ui/App.tsx), Import/Open
dialogs, Finder/Dock file opens (project.json is copied into projects/ by
adoptProjectFile) and a save-before-close handshake. The page only sees
window.mgeNative from electron/preload.ts (src/ui/native.ts). Entry is
electron/start.mjs (sets MGE_ROOT, Homebrew PATH). `npm run app:install`
(scripts/mac-app.ts) makes ~/Applications/Motion Graphics.app: a renamed,
ad-hoc signed copy of Electron.app whose Resources/app stub imports
electron/start.mjs from this folder. Electron is pinned to 44.10.1.

Batch 3 done: expressions (ED-12) as a safe formula language in
src/core/expressions.ts (not JS; Prop.expression; applied through the hook in
interpolate.ts that evaluateComposition installs; broken expressions fall back
to the plain value and checkExpression reports the error), repeaters and
offset paths (ED-09: ShapeLayer.repeater / offsetPath, shape.addOperator,
geometry.ts repeatMatrix / offsetPathD). Tests in tests/m2b.test.ts. MCP has
30 tools; keep it at 30 or fewer (tests/mcp.test.ts).

Batch 4 done: brand kits (ED-15: Project.brand, brand.set, expression
brand("Name"), swatches in colour rows, saved kits in library/brand-kits/)
and templates (ED-16: Composition.template.fields, template.addField/fill,
TemplateDialog, library/templates/<name>/ with assets, "New from template").
library/ is gitignored like projects/. MCP: fill_template; export_cancel was
folded into export_status {cancel} to stay at 30 tools.

Batch 5 done: audio layers (ED-14: AudioLayer with volume Prop and
mediaOffset, waveform on the timeline bar, Detect beats writes "beat"
markers via core/beats.ts, playback through WebAudio) and video layers in
export (ED-23: VideoLayer with role reference|export; export extracts stills
with FFmpeg into .cache/stills/ and the compiler points at them; audio is
mixed and muxed in a second FFmpeg pass: pcm_s24le MOV, aac MP4, opus WebM).

Batch 6 done: Claude extras. CL-09: export_start/export_status take
`wait: true`, which polls the job and sends notifications/progress;
aborting the tool call cancels the export (exporter now survives a cancel:
the killed FFmpeg no longer leaves an unhandled rejection). Export
status/cancel go through EditorPort (LocalPort fakes a job for tests).
CL-10: MCP elicitation via `ask()` in mcp/tools.ts; fill_template with no
values asks for every field, add_layer text with several brand fonts asks
which font; without client support the tool tells Claude what to ask.
CL-11: mcp/prompts.ts registers make_variants, retime_to_audio,
critique_motion (prompts don't count toward the 30-tool cap). CL-12:
skill/motion-graphics-editor/SKILL.md (format, units, paths, motion
conventions); `npm run mcp:setup` installs it in ~/.claude/skills and zips
it for the desktop app; also served as resource mge://skill.

Fusion export (kp asked; not in the PRD): format `fusion` writes
renders/<name>-<comp>-<time>-fusion/ with <comp>.comp (Resolve Fusion page:
File › Import › Fusion Composition), <comp>.setting (paste into a node view),
README and media. src/compiler/fusion.ts is pure: shapes/solids ->
Background + Rectangle/Ellipse/PolylineMask, text -> Text+, PNG/JPG ->
Loader, one Transform per layer and ancestor (Pivot = anchor, drawn at a rest
position; math in the file header), Merge Blend/ApplyMode; easing -> spline
handles, holds -> extra key, expressions/curved paths baked per frame.
Anything else is flattened to a PNG sequence (node-export.ts exportFusion)
and listed in the job's `notes` (shown in the dialog). tests/fusion.test.ts
models Fusion's nodes against the evaluator and parses the files with
Resolve's fuscript when installed. kp confirmed on 5 Nov 2026 that the
lower-third .comp looks right in Resolve's Fusion page (sizes in image-width
units, pivots, text placement, PNG alpha).

Claude's field report fixes (Dec 2026, tests/claude-fixes.test.ts): every
MCP edit goes through mcp/batch.ts `prepareBatch` (unknown fields are errors;
`ref` + "$ref" lets a batch use ids it creates, also inside paths; a command
naming a layer goes to that layer's comp). comp.create takes settings at the
top level; layer.add opts gained roundness, align, strokeColor/strokeWidth,
fill and refuses unknown keys; layer.update sets a Prop's value when given a
plain value; animator.add takes `reveal`; shape.addOperator takes `values`
(a repeater with rotation and no position starts at [0, 0]). Format version
2: ellipses start at 12 o'clock clockwise; v1 ellipses are migrated with
`legacyPath`. Renders queue and use their own .cache/mcp-frames/<uuid>
folder (parallel renders used to overwrite each other). get_layer
`measure: true` and add_layer font warnings use mcp/frames.ts (Local Font
Access in headless Chrome); missing fonts fall back to sans-serif. The MCP
server pins the project it works on: after the user switches, edits and
renders are refused until get_project `open` (bridge openProject; refused
while a change set waits) or begin_change_set. submit_change_set explains
Auto-keep.

Malformed values (Dec 2026, tests/validate.test.ts): a path point without
in/out passed `batch`, the renderer threw and React left an empty window with
autosave gone. src/core/validate.ts now checks every value, easing and whole
layer (against the factory defaults) inside applyCommand; add new Props to
makeLayer/makeEffect and they are covered. src/ui/CrashScreen.tsx wraps App:
if drawing still fails it shows the error, keeps saving (autosave and
flush-save), and retries after every project change. Old files may hold paths
under unknown geometry kinds; they draw as paths and stay editable.

Screenshot export (tests/export-order.test.ts): the slow way, now only the
fallback (see "Fast exports"). EXPORT_PAGES (2) Chrome pages take a PNG per
frame and `inOrder()` puts them back in order for FFmpeg. Force it with
`npm run export -- ... --engine screenshots [--pages n]`.

3D tilt (Dec 2026, kp asked; tests/perspective.test.ts): precomp layers take
an optional `perspective {tiltX, tiltY, distance}` (layer.update patch; null
removes). The renderer draws it as foreignObject > div with a CSS 3D transform
> svg, since SVG transforms are flat; tilted comps are not clipped to their
frame. Measured: no change in export time.
Lens blur: `perspective.dof {fStop, focus, sharpZone}` (renderer `lensBlur`):
one SVG filter, blur levels cross-faded by horizontal bands, following tiltX
only. Chrome re-runs a filter input for every use, so the aperture's 8 taps are
taken from the sharp picture and blurred once at the end: the same picture
(within 5 levels) without blurring 8 times, which was 84% of a frame's time.

Viewer handles (Dec 2026, kp asked; tests/handles.test.ts): with one layer
selected the select tool draws scale handles and a rotate knob around the
anchor (Shift: proportions / 15° steps), the anchor tool (Y) moves the anchor
and shifts position (every keyframe) so the layer stays put. Moving and
scaling snap to the frame and other layers' boxes, Alt skips. Math is pure in
src/ui/handles.ts; drags go through Viewer.tsx `startHandle`/`onMove` with one
coalesceKey per drag. Handles refuse a property driven by an expression.
Box, handles and snapping use `withExpressions()` (evaluate.ts), because
valueAt/worldMatrix leave expressions out outside rendering; a position whose
formula never reads `value` cannot be dragged.

Curve panel and crop (Dec 2026, kp asked for Resolve's keyframe graph;
tests/curves.test.ts): src/ui/GraphEditor.tsx draws every animated property of
the selected layer as value curves (src/ui/curves.ts holds the pure logic). It
shares the timeline's zoom and scroll so playheads align. X and Y of a Prop
share keyframes and easing in the format, so their handles move together; an
even scale is one "xy" curve. Adding a keyframe on a curve splits the bezier
(`splitEase`). Properties with an expression show what it produces, sampled per
frame and cached per project (`formulaFor`). Dragging a hollow point on such a
curve swaps the expression for fitted keyframes (src/ui/fit.ts, within 0.4% of
the range) in the same undo step. `layer.crop {left,right,top,bottom,softness}` (px, layer.update
patch; null removes) is resolved as an extra "intersect" mask in evaluate.ts
(src/core/crop.ts), so renderer and exporters needed no change; text has no
box to crop, and Fusion export flattens cropped layers.

Move to Trash (Dec 2026, kp asked): the bin on a project card sends DELETE
/api/project, which moves the folder with scripts/lib/trash.ts (/usr/bin/trash;
MGE_TRASH redirects it in tests). Refused for names safeName() would change and
while that project exports. Nothing in the app deletes projects for good.

Store safety (Dec 2026, tests/store.test.ts): a PUT of project.json carries
`base`, the revision (mtime-size) the window opened or last saved; an older one
gets 409 and ui.saveState "conflict", and src/ui/ConflictDialog.tsx asks (keep
both, use the other, replace). Saves and renames run in turn (`inTurn` in
api.ts); use `leaveProject()` before switching projects and `saveBeforeClose()`
when closing (keeps both). Scripts may PUT without `base`. Non-GET /api calls
from another Origin are refused. Look folders up with `folderName()`, never
safeName(): Finder-made names may hold accents.

Repaint, frame times and colours (Dec 2026, found while building a beat-timed
reveal; tests/repaint.test.ts, tests/frame-times.test.ts,
tests/export-color.test.ts):
- Chrome does not repaint what a mask covers when a mask INSIDE that mask
  changes, so animated crops, intersect masks and cropped mattes kept their
  first value. Every mask, filter, gradient and clip now goes through
  `define()` in renderer.ts, whose id carries a fingerprint of the content: a
  change inside changes every id above it. Never push to `ctx.defs` directly.
- A nested comp's time is a sum with float noise, which put about a quarter of
  its frames a hair before their own layers and hold keys: one frame late.
  Compare times with `reached()` (src/core/time.ts, 1e-6 s), never with
  `t >= inPoint`. evaluateComposition also puts the time back on its frame, so
  formulas agree with the comp opened on its own.
- Exports convert to Rec.709 and are tagged as such (`rec709()` in
  encoder.ts); files from before are BT.601 without tags. The tags go on
  the frames with setparams, because FFmpeg 9 ignores most of the output
  options. Stills of Rec.709 clips are marked sRGB, or Chrome draws them darker.

Fast exports and playback (Dec 2026, kp asked for Resolve-like speed;
tests/export-raw.test.ts, clips.test.ts, encoder.test.ts, pace.test.ts).
Measured on kp's Mac, 1080p ProRes 4444:

| | before | after |
|---|---|---|
| engine test, 450 frames, all moving | 32 s | 7.4 s |
| templates / Pie Chart, 240 frames | 16 s | 2.8 s |
| fesgas_dms / Chart Sera, 2204 frames, 89 different | 17.5 fps (~2 min) | 2.6 s |
| untitled / Main, 600 frames, video layers | 3.1 fps (~3 min) | 23 s |
| bem-part1 / Main, 769 frames, tilt, lens blur, sound | 1.8 fps (~7 min) | 49 s |
| playing bem-part1 / Main in the Mac app | 6 fps | 30 fps |

- Raw frames: src/compiler/capture.ts runs in the page, draws it on a canvas
  (`content="drawable"`, drawElementImage; Chrome 157+), copies it out (see
  below) and POSTs the changed rows to scripts/lib/frame-server.ts.
  A frame that changes nothing is not drawn or sent: `SvgRenderer.render()`
  returns false when patching touched nothing (`domChanges()` in vdom.ts), so
  never change the drawing's DOM anywhere else.
- The page is opened in a browser context made over CDP, which Playwright does
  not track. On a tracked page every upload is also copied to Playwright and
  takes many times as long. Needs `--disable-frame-rate-limit` (else 60 fps at
  most) and `--expose-gc` (Chrome keeps uploads until a cleanup: 2 GB).
- Do not read the canvas with getImageData: Chrome then moves it to the CPU
  and draws slightly differently. Without Graphite, Chrome is 11 times slower.
- Every export compares its middle frame with a screenshot (`looksLike`).
  That, or any CaptureError, falls back to screenshots with a note in the
  dialog. It only catches big mistakes; the tests hold the fine ones.
- Tilted sheets in exports: drawn on a canvas, Chrome 159 draws straight
  through the tilt and makes curved strokes too thick. So `flatSheet`
  (renderer.ts) gives each sheet a canvas of its own, drawn flat first, as
  large as what the frame shows of its content (`sheetPart`, bounds.ts). A
  floor that runs to the horizon falls back to screenshots.
- encoder.ts: Apple's ProRes encoder (prores_videotoolbox; `checkProRes` tries
  it at the export's size, else prores_ks). In ProRes and PNG a picture that
  stays is encoded once; mov.ts lists it again in the file's index and FFmpeg
  copies that into a normal file. Files are made in .cache/export-<id>/ and
  moved to renders/ when finished.
- clips.ts: video layers are decoded by FFmpeg while exporting and handed over
  as BMP with alpha, frame-exact also after a jump. HDR clips still go through
  extractStills. Claude's frame checks (mcp/frames.ts) use the same server.
- Playback is limited by the graphics chip, not by React. Chrome paints a
  tilted sheet at the full screen density for the size it is laid out at, so
  `liveSheet` lays it out at the size shown while playing or scrubbing. The
  Playback menu (pace.ts) draws the whole picture at half or quarter size when
  Auto sees frames missing. Paused (Viewer.tsx, SETTLE) all of it is at full
  quality. Measure in the Electron app: it is slower than Chrome here.
- Node 26: spawnSync with a large input and output froze about 1 time in 160.
  Use spawn for picture data.

Overlapping copies and fitted effects (26 Dec 2026, kp asked for the
bottleneck; tests/export-raw.test.ts, tests/effect-area.test.ts). Measured like
the table above:

| | before | after |
|---|---|---|
| bem-part1 / Main, whole export | 48 s | 34 s |
| nine other films, export | | 1.06 to 1.34 times as fast |
| bem-part1 / Main from 13 s, playback at Full | 18.5 fps | 23 fps |
| bem-recovered / Main from 13 s, playback at Full | 15.5 fps | 24 fps |

- capture.ts copies a frame out through WebGPU (`readWithGpu`) while the page
  draws the next one. VideoFrame.copyTo stops the page until the graphics chip
  is done; it is the fallback. WebGPU does not throw what it refuses, and an
  export would come out empty, so it is tried once at the start and listened to
  ("uncapturederror") from then on. Both ways give the same pixels within one
  level.
- Effects work on `effectArea` (renderer.ts), the layer's `drawnBox`
  (bounds.ts), no longer on three times the comp. A box that is too small cuts
  something off, so a new kind of layer or effect needs its reach in bounds.ts
  and a scene in tests/effect-area.test.ts. Text boxes follow the real ink
  (`MeasureText.ink`): letters of Zapfino reach twice their size past the line.
- Left at Full quality: nested comps that never change (desk, pins, logos) are
  drawn again for every frame. With pictures in their place, and the above,
  bem-part1 played at 30 fps. Not built.

Milestone 2 (P1) is complete. Then, in PRD order:
1. Resolve-ready export polish and Gate 1 (kp finishes a 15 s overlay by hand).
2. Mask path and gradient handles in the viewer; local font list.
3. Frame cache for playback: not needed so far. kp's heaviest comp plays at its
   full frame rate with Playback on Auto (measured Dec 2026).


## Conventions

- Keep the project format backward compatible; bump `PROJECT_FORMAT_VERSION`
  and migrate in `src/core/project-io.ts` when it must change.
- Pin engine versions (HyperFrames is 0.9.4 in `scripts/engine-test.ts` and
  `scripts/export.ts`).
- Small commits, each passing the checks above.
