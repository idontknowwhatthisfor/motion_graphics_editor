import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createStoreMiddleware, folderName } from "../scripts/vite-project-store";

let root: string;
let server: Server;
let origin: string;
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "mge-store-"));
  const store = createStoreMiddleware({ root, bridgeToken: () => null, load: async () => ({}) as never });
  server = createServer((q, s) => store(q, s, () => s.end()));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(() => {
  server.close();
  rmSync(root, { recursive: true, force: true });
});
const file = (n: string) => join(root, "projects", n, "project.json");
const put = async (name: string, base: string | null, body: object, more = "") => {
  const r = await fetch(`${origin}/api/project?name=${encodeURIComponent(name)}${base === null ? "" : `&base=${encodeURIComponent(base)}`}${more}`, { method: "PUT", body: JSON.stringify(body) });
  return { status: r.status, ...((await r.json()) as { revision?: string; conflict?: string }) };
};

describe("saving from two windows", () => {
  it("refuses a save that started from an older copy, and never loses the other one", async () => {
    const first = await put("a", "none", { n: 1 });
    expect(first.status).toBe(200);
    const open = (await fetch(`${origin}/api/project?name=a`)).headers.get("x-mge-revision")!;
    expect(open).toBe(first.revision);
    const second = await put("a", open, { n: 22 });
    expect(await put("a", open, { n: 333 })).toMatchObject({ status: 409, conflict: "changed" });
    expect(readFileSync(file("a"), "utf8")).toBe('{"n":22}');
    expect(await put("a", open, { n: 22 })).toMatchObject({ status: 200, revision: second.revision }); // same content: nothing to lose
    expect((await put("a", open, { n: 333 }, "&force=1")).status).toBe(200);
    const history = readdirSync(join(root, "projects/a/versions")).map((v) => readFileSync(join(root, "projects/a/versions", v), "utf8"));
    expect(history).toContain('{"n":22}');
  });

  it("does not take over an existing name, or bring back a removed project", async () => {
    const { revision } = await put("a", "none", { n: 1 });
    expect(await put("a", "none", { n: 2 })).toMatchObject({ status: 409, conflict: "changed" });
    rmSync(join(root, "projects/a"), { recursive: true });
    expect(await put("a", revision!, { n: 2 })).toMatchObject({ status: 409, conflict: "gone" });
    expect(existsSync(file("a"))).toBe(false);
  });
});

it("other websites cannot change anything; this app's own page and scripts can", async () => {
  await put("a", "none", { n: 1 });
  const rename = async (headers: Record<string, string>, to: string) => (await fetch(`${origin}/api/rename?name=a&to=${to}`, { method: "POST", headers })).status;
  expect(await rename({ origin: "https://example.com" }, "b")).toBe(403);
  expect(await rename({ origin: "null" }, "b")).toBe(403);
  expect(await rename({ origin: "http://127.0.0.1:1" }, "b")).toBe(403);
  expect(existsSync(file("a"))).toBe(true);
  expect(await rename({ origin }, "b")).toBe(200);
  expect(existsSync(file("b"))).toBe(true);
});

describe("folder names", () => {
  it("finds folders exactly as they are named, and cleans only new names", () => {
    const projects = join(root, "projects");
    for (const n of ["Café", ".hidden"]) mkdirSync(join(projects, n));
    expect(folderName(projects, "Café").normalize("NFC")).toBe("Café");
    expect(folderName(projects, "Café".normalize("NFD")).normalize("NFC")).toBe("Café");
    expect(folderName(projects, "Né w/x")).toBe("N_ w_x");
    expect(folderName(projects, "..")).toBe("untitled");
    expect(folderName(projects, "../Café")).toBe("_Caf_");
    expect(folderName(projects, ".hidden")).toBe("hidden");
  });

  it("opens, saves, copies with media and renames an accented project", async () => {
    mkdirSync(join(root, "projects/Café/assets"), { recursive: true });
    writeFileSync(file("Café"), "{}");
    writeFileSync(join(root, "projects/Café/assets/x.txt"), "x");
    const q = `name=${encodeURIComponent("Café")}`;
    const open = await fetch(`${origin}/api/project?${q}`);
    expect(open.status).toBe(200);
    expect((await put("Café", open.headers.get("x-mge-revision")!, { n: 1 })).status).toBe(200);
    const { name } = (await (await fetch(`${origin}/api/copy?${q}`, { method: "POST" })).json()) as { name: string };
    expect(existsSync(join(root, "projects", name, "assets/x.txt"))).toBe(true);
    expect((await fetch(`${origin}/api/rename?${q}&to=plain`, { method: "POST" })).status).toBe(200);
    expect(readFileSync(file("plain"), "utf8")).toBe('{"n":1}');
  });
});
