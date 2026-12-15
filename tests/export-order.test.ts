import { describe, expect, it } from "vitest";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { engineTestProject } from "../src/core/samples";
import { exportDirect, inOrder } from "../scripts/lib/node-export";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("parallel export frames", () => {
  it("yields every frame in order even when a later one finishes first", async () => {
    let running = 0;
    let peak = 0;
    const bySlot: Record<number, number> = {};
    const out: number[] = [];
    const frames = inOrder(11, 2, async (i, slot) => {
      bySlot[slot] = (bySlot[slot] ?? 0) + 1;
      expect(bySlot[slot]).toBe(1); // a page never draws two frames at once
      peak = Math.max(peak, ++running);
      await wait(i % 2 ? 1 : 8);
      running--;
      bySlot[slot]--;
      return i;
    });
    for await (const f of frames) out.push(f);
    expect(out).toEqual([...Array(11).keys()]);
    expect(peak).toBe(2);
  });

  it("handles fewer frames than pages, and no frames", async () => {
    for (const total of [0, 1]) {
      const out: number[] = [];
      for await (const f of inOrder(total, 2, async (i) => i)) out.push(f);
      expect(out).toHaveLength(total);
    }
  });

  it("reports a failed frame, and stops starting frames after a cancel", async () => {
    await expect(
      (async () => {
        for await (const _ of inOrder(6, 2, async (i) => { if (i === 3) throw new Error("frame 3 broke"); return i; }));
      })(),
    ).rejects.toThrow("frame 3 broke");
    let started = 0;
    for await (const i of inOrder(100, 2, async (i) => (started++, i))) if (i === 4) break;
    await wait(5);
    expect(started).toBeLessThanOrEqual(7);
  });

  it("writes one PNG per frame when nobody listens for progress", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mge-png-"));
    try {
      const project = structuredClone(engineTestProject());
      project.compositions[0].duration = 0.2;
      const r = await exportDirect(project, dir, undefined, { format: "png", out: join(dir, "out"), width: 320 });
      expect(r.frames).toBe(6);
      expect(readdirSync(join(dir, "out")).sort()).toEqual([0, 1, 2, 3, 4, 5].map((n) => `frame_0000${n}.png`));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
