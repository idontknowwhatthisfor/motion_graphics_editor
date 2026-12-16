/**
 * Turn a sampled motion (what a formula produces, one value per frame) into
 * as few keyframes as follow it closely, with bezier easing between them.
 * Pure, tested in tests/curves.test.ts.
 */
import { applyEase } from "../core/easing";
import type { AnimValue, Ease, Vec2 } from "../core/types";

export interface FitKey {
  t: number;
  v: number | Vec2;
  ease: Ease;
}

/** How far the keyframes may stray from the samples, as a part of the motion's range. */
const TOLERANCE = 0.004;

/** Moves up to this many frames get a wider search for one easing that fits. */
const SHORT = 12;

/** The bezier parameter where its x is u. */
function along(x1: number, x2: number, u: number): number {
  if (x1 === 1 / 3 && x2 === 2 / 3) return u;
  let [lo, hi] = [0, 1];
  for (let i = 0; i < 30; i++) {
    const s = (lo + hi) / 2;
    if (3 * (1 - s) * (1 - s) * s * x1 + 3 * (1 - s) * s * s * x2 + s ** 3 < u) lo = s;
    else hi = s;
  }
  return (lo + hi) / 2;
}

export function fitKeyframes(values: AnimValue[], step: number): FitKey[] {
  const rows = values.map((v) => (Array.isArray(v) ? v : [v as number]));
  const n = rows.length - 1;
  const dims = rows[0].map((_, d) => rows.map((r) => r[d]));
  const ranges = dims.map((s) => s.reduce((m, x) => Math.max(m, x), -Infinity) - s.reduce((m, x) => Math.min(m, x), Infinity));
  const tol = ranges.map((r) => Math.max(r * TOLERANCE, Math.max(...ranges) * 0.0005, 1e-4));
  const round = (x: number, p = 1000) => Math.round(x * p) / p + 0;
  const valueOf = (i: number) => (Array.isArray(values[i]) ? (rows[i].map((x) => round(x)) as Vec2) : round(rows[i][0]));

  // Keyframes belong where motion starts, stops or turns around.
  const breaks = new Set([0, n]);
  dims.forEach((s, d) => {
    const eps = Math.max(1e-9, ranges[d] * 1e-7);
    for (let i = 1; i < n; i++) {
      const a = s[i] - s[i - 1];
      const b = s[i + 1] - s[i];
      if (Math.abs(a) < eps !== Math.abs(b) < eps || (a * b < 0 && Math.abs(a) > eps)) breaks.add(i);
    }
  });

  /** The sample a stretch i..j misses by most with progress p, in tolerances. */
  const worst = (i: number, j: number, p: (u: number) => number) => {
    let at = i + 1;
    let err = 0;
    for (let k = i + 1; k < j; k++) {
      const q = p((k - i) / (j - i));
      dims.forEach((s, d) => {
        const e = Math.abs(s[i] + (s[j] - s[i]) * q - s[k]) / tol[d];
        if (e > err) (err = e), (at = k);
      });
    }
    return { at, err };
  };
  /** The best bezier from sample i to j with its handles at x1 and x2 (least squares on their heights). */
  const bezier = (i: number, j: number, x1: number, x2: number) => {
    const delta = dims.map((s) => s[j] - s[i]);
    const size = delta.reduce((m, x) => m + x * x, 0);
    if (size < 1e-12) return null;
    let [aa, ab, bb, ap, bp] = [0, 0, 0, 0, 0];
    for (let k = i + 1; k < j; k++) {
      const s = along(x1, x2, (k - i) / (j - i));
      const a = 3 * (1 - s) * (1 - s) * s;
      const b = 3 * (1 - s) * s * s;
      const p = dims.reduce((m, c, d) => m + delta[d] * (c[k] - c[i]), 0) / size - s ** 3;
      (aa += a * a), (ab += a * b), (bb += b * b), (ap += a * p), (bp += b * p);
    }
    const det = aa * bb - ab * ab;
    if (det < 1e-9) return null;
    // Between two breaks the motion never turns around, and handles inside 0..1 keep the easing that way too.
    // Without this a short move could dip between frames, unseen until somebody stretches it.
    const box = (y: number) => round(Math.min(1, Math.max(0, y)), 10000);
    let y1 = box((ap * bb - bp * ab) / det);
    const y2 = box((bp - ab * y1) / bb);
    y1 = box((ap - ab * y2) / aa);
    const ease: Ease = { kind: "bezier", x1, y1, x2, y2 };
    return { ease, ...worst(i, j, (u) => applyEase(ease, u)) };
  };
  const out: FitKey[] = [];
  const fit = (i: number, j: number): void => {
    let { at, err } = worst(i, j, (u) => u);
    let ease: Ease = { kind: "linear" };
    if (err > 1) {
      const best = bezier(i, j, 1 / 3, 2 / 3);
      if (best) at = best.at;
      let found = best && best.err <= 1 ? best : null;
      // A short move rarely starts exactly on a frame, so a plain cubic misses it; try other handle lengths
      // before spending a keyframe on every frame.
      if (!found && j - i <= SHORT)
        for (let a = 0; a <= 10; a++)
          for (let b = 0; b <= 10; b++) {
            const w = bezier(i, j, a / 10, b / 10);
            if (w && w.err <= 1 && (!found || w.err < found.err)) found = w;
          }
      if (found) (err = found.err), (ease = found.ease);
    }
    if (err <= 1) return void out.push({ t: i * step, v: valueOf(i), ease });
    fit(i, at);
    fit(at, j);
  };
  const stops = [...breaks].sort((a, b) => a - b);
  for (let k = 1; k < stops.length; k++) fit(stops[k - 1], stops[k]);
  out.push({ t: n * step, v: valueOf(n), ease: { kind: "linear" } });

  // Standing still before the first or after the last move needs no keyframe.
  const same = (a: FitKey, b: FitKey) => String(a.v) === String(b.v);
  while (out.length > 1 && same(out[0], out[1])) out.shift();
  while (out.length > 1 && same(out[out.length - 1], out[out.length - 2])) out.pop();
  return out;
}
