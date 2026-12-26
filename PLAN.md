# Plan: exports without Google Chrome

**Status (26 Dec 2026): waiting for the final version of Electron 46.** kp
decided to wait instead of using the test version. Nothing is built yet.

## In short

Google Chrome now draws every export and every frame Claude checks. The Mac app
is built on Electron, which has its own browser engine (Chromium). That engine
will take over, so using the app no longer needs Google Chrome.

- **Gain:** Google Chrome updates itself, and an update could change or break
  exports. The app's engine only changes when we update it.
- **No gain in speed.** It is still Chromium, just not Google Chrome.
- **Not part of this plan:** a drawing engine of our own, without any browser.
  That is what could make exports much faster (see the end).

## When to start

When Electron 46 is final: planned for 5 January 2027, which can still move.
Check with `npm view electron version` or
https://releases.electronjs.org/schedule. Then ask Claude to carry out PLAN.md.

## What was tested (26 Dec 2026, kp's Mac, on copies)

`src/compiler/capture.ts` ran unchanged in a hidden window of a second Electron
process, for these exports:

| | Google Chrome 159 | Electron 46.0.0-beta.8 (Chromium 160) |
|---|---|---|
| bem-part1 / Main, whole export | 34.7 s | 34.3 s |
| peak memory, 77 frames of it | 2126 MB | 1831 MB |

- Compared frames were identical in Pie Chart, KPI dashboard, bem-part1 and
  bem-recovered. In untitled / Main, 4 pixels differed in 25 frames.
- Electron 44.10.1 (in the app now) exports charts, but its page crashes on
  bem-part1. 45.8.2 crashes on it too. The cause was not looked into.
- Not tested: the editor itself on 46, screenshots and Claude's frame checks in
  Electron, starting the engine from the installed app, cancelling, 4K.

## Steps

Each step is its own commit, with all checks from CLAUDE.md passing.

1. **Test the final version first, on a copy.** Export bem-part1, bem-recovered,
   untitled and a chart; compare time, memory and raw frames with Chrome. If
   bem-part1 crashes or looks different, stop and tell kp.
2. **Update Electron**, pinned to the exact version. The editor window moves from
   Chromium 152 to 160 and the app's Node from 24 to 26, so also check playback
   speed at Full, saving, the menus and sound. Run `npm run app:install` again:
   the installed app is a copy of Electron.
3. **Move exports.**
   - A small script opens the page in a hidden window, in a process of its own:
     its switches must not reach the editor, and a crash must not take the
     editor down.
   - Start the Electron in `node_modules`, so the installed app, the dev server
     and `npm run export` all work the same way.
   - `frames()` in `scripts/lib/frame-server.ts` starts it instead of opening a
     page over CDP. Cancelling, crashing and closing the app must all end it.
   - The comparison with a screenshot (`looksLike`) and the slow screenshot
     export move too. First see if Playwright can drive this window, as
     `e2e:app` does with the app; otherwise use Electron's `capturePage()`.
4. **Move Claude's frame checks** (`mcp/frames.ts`): frames, layer measuring and
   the list of installed fonts, which needs a permission in Electron. Keep it
   closing after 2 idle minutes.
5. **Tidy up.** Add tests for a crash and a cancel, reword messages that name
   Chrome, and update README.md and the "always Google Chrome" rule in CLAUDE.md.

Google Chrome stays for two developer tools only: the automated tests that open
the editor in a browser, and the HyperFrames comparison in `engine-test`. The
tests of the picture itself must run in the app's engine.

### Settings that worked

- Window: `show: false`, `backgroundThrottling: false`
- Switches: `--disable-frame-rate-limit --disable-gpu-vsync
  --font-render-hinting=none --force-device-scale-factor=1
  --js-flags=--expose-gc`
- A temporary `userData` folder per run; `ELECTRON_RUN_AS_NODE` and
  `NODE_OPTIONS` removed from the environment.
- The test also set `enableBlinkFeatures: "CanvasDrawElement"`. Chromium 157 and
  later should not need it.

## Done when

- With Google Chrome made unavailable, the app exports every format, and
  Claude's frame checks, measuring and font warnings work.
- bem-part1 exports in about the same time and memory as with Chrome.
- Raw frames match Chrome's, apart from a few single pixels.
- All checks pass, and kp has looked at one export in Resolve.

**Way back:** undo the commits and run `npm install`, `npm run build` and
`npm run app:install`. No project file changes.

## Later, only if speed matters more: our own drawing engine

Of bem-part1's 34 s, compressing the file takes 7. Nearly all the rest is the
browser drawing and copying frames. An engine of our own would mean rebuilding
text, shadows, glows, masks, blending, 3D tilt and lens blur, with every film
still looking the same. It is by far the biggest job and has not been tested. A
smaller step for playback is drawing nested comps that never change only once
(see CLAUDE.md, "Overlapping copies and fitted effects").
