import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createStoreMiddleware } from "../scripts/vite-project-store";

const root = mkdtempSync(join(tmpdir(), "mge-trash-"));
afterEach(() => {
  delete process.env.MGE_TRASH;
  rmSync(root, { recursive: true, force: true });
});

it("a project cannot go to the Trash while it exports, and a second one of the same name keeps both", async () => {
  process.env.MGE_TRASH = join(root, "trash");
  const make = () => {
    mkdirSync(join(root, "projects/a"), { recursive: true });
    writeFileSync(join(root, "projects/a/project.json"), "{}");
  };
  let finish = () => {};
  const load = async () =>
    ({
      parseProject: () => ({ compositions: [], activeCompId: "" }),
      exportDirect: () => new Promise((r) => (finish = () => r({}))),
      EXPORT_FORMATS: ["mp4"],
      EXPORT_EXT: { mp4: ".mp4" },
    }) as never;
  const store = createStoreMiddleware({ root, bridgeToken: () => null, load });
  const server = createServer((q, s) => store(q, s, () => s.end()));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  const trash = async () => (await fetch(`${url}/project?name=a`, { method: "DELETE" })).status;
  try {
    make();
    expect((await fetch(`${url}/export?name=a`, { method: "POST", body: '{"format":"mp4"}' })).status).toBe(200);
    expect(await trash()).toBe(409);
    expect(existsSync(join(root, "projects/a"))).toBe(true);
    finish();
    await new Promise((r) => setTimeout(r, 20));
    expect(await trash()).toBe(200);
    make();
    expect(await trash()).toBe(200);
    expect(existsSync(join(root, "trash/a")) && existsSync(join(root, "trash/a 2"))).toBe(true);
  } finally {
    server.close();
  }
});
