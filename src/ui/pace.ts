/**
 * Playback quality, like Resolve's timeline resolution: when the graphics chip
 * cannot draw every frame in time, the picture is drawn coarser while playing.
 * It only changes what you see while it plays: paused, and in exports,
 * everything is at full quality.
 */
export type PlaybackQuality = "auto" | "full" | "half" | "quarter";
/** Share of the full resolution, in width and height. */
export const LEVELS: Record<Exclude<PlaybackQuality, "auto">, number> = { full: 1, half: 0.5, quarter: 0.25 };

/** Watched this long before deciding (ms). */
const WATCH = 600;
/** Fewer frames than this share of them shown in time means it does not keep up. */
const ENOUGH = 0.9;
/** Most screens show 60 frames a second at best, so do not wait for more than this many. */
const FASTEST = 50;
/** The first moments after a change do not count: loading, and drawing everything anew (ms). */
const SETTLE = 300;
/** After this long without a frame the window was hidden, or the Mac asleep (ms). */
const AWAY = 1000;

/** Finds the level at which a composition plays at its full frame rate. */
export class Pace {
  private since: number | null = null;
  private last = 0;
  private shown = 0;
  private fps: number;
  constructor(
    fps: number,
    public level = 1,
  ) {
    this.fps = Math.min(fps, FASTEST);
  }

  /** Tell it that a new frame is shown at `now` (ms). Returns the level to draw at from here on. */
  frame(now: number): number {
    if (this.since === null || now - this.last > AWAY) this.restart(now);
    this.last = now;
    if (now < this.since!) return this.level;
    this.shown++;
    const watched = now - this.since!;
    if (watched < WATCH) return this.level;
    const keptUp = this.shown - 1 >= ENOUGH * (watched / 1000) * this.fps;
    if (!keptUp && this.level > LEVELS.quarter) {
      this.level /= 2;
      this.restart(now);
    } else {
      this.since = now;
      this.shown = 1;
    }
    return this.level;
  }
  private restart(now: number) {
    this.since = now + SETTLE;
    this.shown = 0;
  }
}

/** What Auto found per composition, for the next time it plays; tried again at full after a minute. */
const found = new Map<string, { level: number; at: number }>();
const KEEP = 60_000;
export function rememberLevel(compId: string, level: number, now: number) {
  if (level < 1) found.set(compId, { level, at: now });
}
export function startLevel(quality: PlaybackQuality, compId: string, now: number): number {
  if (quality !== "auto") return LEVELS[quality];
  const f = found.get(compId);
  return f && now - f.at < KEEP ? f.level : 1;
}
