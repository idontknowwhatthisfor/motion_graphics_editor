/** Playback quality "Auto" (src/ui/pace.ts): coarser only when playback cannot keep up. */
import { describe, expect, it } from "vitest";
import { Pace, rememberLevel, startLevel } from "../src/ui/pace";

/** Show frames for some seconds; `rate(level)` is how many a second the graphics chip manages. */
function play(pace: Pace, seconds: number, rate: (level: number) => number, from = 0): { level: number; at: number[]; now: number } {
  const at: number[] = [];
  let level = pace.level;
  let now = from;
  while (now < from + seconds * 1000) {
    const next = pace.frame(now);
    if (next !== level) at.push(Math.round(now - from));
    level = next;
    now += 1000 / rate(level);
  }
  return { level, at, now };
}

describe("playback quality", () => {
  it("stays at full while it keeps up, small hiccups included", () => {
    for (const fps of [24, 25, 30, 60]) expect(play(new Pace(fps), 20, () => fps).level).toBe(1);
    const pace = new Pace(30);
    let now = 0;
    // Slow to start, then one dropped frame a second.
    for (let i = 0; i < 300; i++) expect(pace.frame((now += i < 3 ? 90 : i % 30 ? 1000 / 30 : 2000 / 30))).toBe(1);
  });

  it("goes down within a second, as far as needed and no further", () => {
    const heavy = play(new Pace(30), 10, (level) => Math.min(30, 20 / level));
    expect(heavy.level).toBe(0.5);
    expect(heavy.at).toHaveLength(1);
    expect(heavy.at[0]).toBeLessThan(1100);
    expect(play(new Pace(30), 10, (level) => Math.min(30, 8 / level)).level).toBe(0.25);
    expect(play(new Pace(30), 10, () => 2).level).toBe(0.25); // it does not get any coarser
  });

  it("does not ask for more frames than a screen shows", () => {
    expect(play(new Pace(120), 5, () => 60).level).toBe(1);
  });

  it("does not mistake a hidden window for a slow one", () => {
    const pace = new Pace(30);
    const { now } = play(pace, 1.2, () => 30);
    expect(play(pace, 5, () => 30, now + 8000).level).toBe(1);
  });

  it("starts where it ended up last time, and tries full again after a minute", () => {
    expect(startLevel("auto", "comp", 0)).toBe(1);
    rememberLevel("comp", 0.5, 1000);
    expect(startLevel("auto", "comp", 30_000)).toBe(0.5);
    expect(startLevel("auto", "other", 30_000)).toBe(1);
    expect(startLevel("auto", "comp", 62_000)).toBe(1);
    expect([startLevel("full", "comp", 2000), startLevel("half", "comp", 2000), startLevel("quarter", "comp", 2000)]).toEqual([1, 0.5, 0.25]);
  });
});
