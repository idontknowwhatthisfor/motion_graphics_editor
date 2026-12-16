/** Talks to the local project store (scripts/vite-project-store.ts). */
import { makeProject } from "../core/factory";
import { parseProject, serializeProject } from "../core/project-io";
import { lowerThirdProject } from "../core/samples";
import type { Asset, BrandKit, Project } from "../core/types";
import { editor, getUI, setUI, toast } from "./state";

export function assetUrl(a: Asset): string {
  if (a.src.startsWith("data:") || a.src.startsWith("blob:") || a.src.startsWith("http")) return a.src;
  return `/projects/${encodeURIComponent(getUI().projectName)}/${a.src}`;
}

export async function listProjects(): Promise<{ name: string; modified: number }[]> {
  const r = await fetch("/api/projects");
  return r.ok ? r.json() : [];
}

/** The saved copy this window's work is based on (see `base` in the store's PUT). */
let disk: { name: string; revision: string } | null = null;

// Saves and renames run one after another: overlapping ones would look like somebody else's changes.
let queue: Promise<unknown> = Promise.resolve();
function inTurn<T>(job: () => Promise<T>): Promise<T> {
  const r = queue.then(job);
  queue = r.catch(() => undefined);
  return r;
}

export const saveProject = (opts: { version?: boolean; force?: boolean } = {}): Promise<boolean> => inTurn(() => saveNow(opts));

async function saveNow(opts: { version?: boolean; force?: boolean }): Promise<boolean> {
  // On the project list the editor holds no open project (at launch it is the
  // built-in sample), so there is nothing to save and no folder to overwrite.
  if (getUI().screen !== "editor") return true;
  // Another window's work is in the way until the user picks what to keep.
  if (getUI().saveState === "conflict" && !opts.force) return false;
  const name = getUI().projectName;
  setUI({ saveState: "saving" });
  const rev = editor.revision;
  try {
    const base = disk?.name === name ? disk.revision : "none";
    const r = await fetch(`/api/project?name=${encodeURIComponent(name)}&base=${encodeURIComponent(base)}${opts.version ? "&version=1" : ""}${opts.force ? "&force=1" : ""}`, {
      method: "PUT",
      body: serializeProject(editor.project),
    });
    const j = await r.json();
    if (j.conflict) {
      setUI({ saveState: "conflict", conflict: j.conflict, playing: false });
      return false;
    }
    if (!r.ok) throw new Error(j.error);
    disk = { name, revision: j.revision };
    setUI({ saveState: editor.revision === rev ? "saved" : "dirty", diskName: name });
    try {
      localStorage.setItem("mge:last", name);
    } catch {
      /* private mode */
    }
    return true;
  } catch (e) {
    setUI({ saveState: "offline" });
    try {
      localStorage.setItem(`mge:backup:${name}`, serializeProject(editor.project));
    } catch {
      /* storage full or blocked */
    }
    if (opts.version) toast(`Save failed: ${(e as Error).message}`, "error");
    return false;
  }
}

/** Save what is open before switching away. False: another window changed it, and the user must choose first. */
export async function leaveProject(): Promise<boolean> {
  if (getUI().screen !== "editor") return true;
  if (getUI().saveState !== "saved") await saveProject();
  return getUI().saveState !== "conflict";
}

/** Keep this window's work as a project of its own, next to the one another window changed. */
export async function saveAsCopy(): Promise<boolean> {
  const from = getUI().projectName;
  const r = await fetch(`/api/copy?name=${encodeURIComponent(from)}`, { method: "POST" }).catch(() => null);
  if (!r?.ok) {
    toast("Could not make a copy: the project store is offline", "error");
    return false;
  }
  const { name } = await r.json();
  setUI({ projectName: name, diskName: null, saveState: "dirty" });
  const ok = await saveProject({ version: true });
  if (ok) toast(`Your version is now "${name}"`);
  return ok;
}

/** The window is about to close, so there is nobody to ask: keep both versions. */
export async function saveBeforeClose(): Promise<void> {
  if (!(await leaveProject())) await saveAsCopy();
}

/** Back in this window: if another one saved the project meanwhile and nothing here is unsaved, show the newer copy. */
export async function refreshIfStale(): Promise<void> {
  const idle = () => getUI().screen === "editor" && getUI().saveState === "saved" && !getUI().dialog && disk?.name === getUI().projectName;
  if (!idle()) return;
  const { name, revision } = disk!;
  const r = await fetch(`/api/revision?name=${encodeURIComponent(name)}`).catch(() => null);
  const now = r?.ok ? (await r.json()).revision : null;
  if (!now || now === revision || !idle() || disk?.revision !== revision) return;
  const { time } = getUI();
  if (await openProject(name)) {
    setUI({ time });
    toast("Reloaded: this project was changed in another window");
  }
}

export async function openProject(name: string): Promise<boolean> {
  const r = await fetch(`/api/project?name=${encodeURIComponent(name)}`);
  if (!r.ok) return false;
  const p = parseProject(await r.text());
  disk = { name, revision: r.headers.get("x-mge-revision") ?? "" };
  setUI({ projectName: name, diskName: name, selection: [], keys: [], time: 0, screen: "editor", dialog: null });
  editor.load(p);
  setUI({ saveState: "saved" });
  try {
    localStorage.setItem("mge:last", name);
  } catch {
    /* private mode */
  }
  return true;
}

/** Start a project under a name no other project uses, and save it at once so it shows in the list. */
async function startProject(p: Project, name: string): Promise<boolean> {
  if ((await listProjects()).some((x) => x.name === name)) {
    toast(`A project named "${name}" already exists`, "error");
    return false;
  }
  if (!(await leaveProject())) return false;
  disk = null;
  editor.load(p);
  setUI({ projectName: name, diskName: null, selection: [], keys: [], time: 0, screen: "editor", dialog: null, saveState: "dirty" });
  return saveProject();
}
export const createProject = (name: string) => startProject(makeProject(name), name);

/** The sample lower third, as a new project (lower-third-sample, -2, -3...). */
export async function openSample(): Promise<boolean> {
  const taken = new Set((await listProjects()).map((x) => x.name));
  let name = "lower-third-sample";
  for (let i = 2; taken.has(name); i++) name = `lower-third-sample-${i}`;
  return startProject(lowerThirdProject(), name);
}

/** Back to the project list, saving what is open first. */
export async function goHome(): Promise<void> {
  if (getUI().screen !== "editor") return;
  if (!(await leaveProject())) return;
  setUI({ screen: "home", dialog: null, playing: false });
}

/** A unique default for the New project field: untitled, untitled-2... */
export function freeName(taken: { name: string }[], stem = "untitled"): string {
  const names = new Set(taken.map((x) => x.name));
  let n = stem;
  for (let i = 2; names.has(n); i++) n = `${stem}-${i}`;
  return n;
}

/**
 * Rename the open project. When this session has it on disk, its folder
 * (with assets and versions) is moved; otherwise the next save just goes to
 * the new name. Names already taken are refused, never overwritten.
 */
export async function renameProject(to: string): Promise<boolean> {
  const from = getUI().projectName;
  if (!to || to === from) return true;
  if ((await listProjects()).some((p) => p.name === to)) {
    toast(`A project named "${to}" already exists`, "error");
    return false;
  }
  // In turn with the saves: a running one would recreate the old folder.
  return inTurn(() => renameNow(from, to));
}
async function renameNow(from: string, to: string): Promise<boolean> {
  const { diskName, saveState } = getUI();
  if (saveState === "conflict") return false;
  if (diskName === from) {
    const rev = editor.revision;
    setUI({ saveState: "saving" }); // holds the autosave off during the move
    const r = await fetch(`/api/rename?name=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`, { method: "POST" }).catch(() => null);
    if (!r?.ok) {
      setUI({ saveState });
      toast(`Rename failed: ${r ? (await r.json()).error : "the project store is offline"}`, "error");
      return false;
    }
    if (disk?.name === from) disk = { ...disk, name: to };
    setUI({ projectName: to, diskName: to, saveState: editor.revision === rev ? saveState : "dirty" });
  } else setUI({ projectName: to, saveState: "dirty" });
  try {
    localStorage.setItem("mge:last", to);
  } catch {
    /* private mode */
  }
  toast(`Renamed to ${to}`);
  return true;
}

/** Move a project's folder (with its versions and media) to the Trash. Only from the project list. */
export async function trashProject(name: string): Promise<boolean> {
  // Let a running save finish first, or it would recreate the folder.
  while (getUI().saveState === "saving") await new Promise((r) => setTimeout(r, 50));
  const r = await fetch(`/api/project?name=${encodeURIComponent(name)}`, { method: "DELETE" }).catch(() => null);
  if (!r?.ok) {
    toast(`Could not move "${name}" to the Trash: ${r ? (await r.json()).error : "the project store is offline"}`, "error");
    return false;
  }
  try {
    if (localStorage.getItem("mge:last") === name) localStorage.removeItem("mge:last");
  } catch {
    /* private mode */
  }
  toast(`"${name}" is in the Trash`);
  return true;
}

export async function listVersions(): Promise<string[]> {
  const r = await fetch(`/api/versions?name=${encodeURIComponent(getUI().projectName)}`);
  return r.ok ? r.json() : [];
}
export async function loadVersion(v: string): Promise<Project> {
  const r = await fetch(`/api/version?name=${encodeURIComponent(getUI().projectName)}&v=${encodeURIComponent(v)}`);
  return parseProject(await r.text());
}

/** Upload into the project's assets/. hasAudio: whether a video has sound (null: unknown). */
export async function uploadAsset(file: File): Promise<{ src: string; hasAudio: boolean | null }> {
  try {
    const r = await fetch(`/api/asset?name=${encodeURIComponent(getUI().projectName)}&file=${encodeURIComponent(file.name)}`, { method: "PUT", body: file });
    if (!r.ok) throw new Error("upload failed");
    const { src, hasAudio } = await r.json();
    return { src, hasAudio: hasAudio ?? null };
  } catch {
    // No local server (static build): embed small files as data URLs.
    if (file.size > 20 * 1024 * 1024) throw new Error("Large media needs the local server (npm run dev)");
    return await new Promise((res) => {
      const fr = new FileReader();
      fr.onload = () => res({ src: String(fr.result), hasAudio: null });
      fr.readAsDataURL(file);
    });
  }
}

export interface ExportRequest {
  format: "prores4444" | "mp4" | "png" | "webm" | "gif" | "fusion";
  fps?: number;
  width?: number;
}
export async function startExport(req: ExportRequest): Promise<{ id: string; out: string }> {
  if (!(await saveProject()) && getUI().saveState === "conflict") throw new Error("This project was changed in another window. Choose which version to keep first.");
  const r = await fetch(`/api/export?name=${encodeURIComponent(getUI().projectName)}`, {
    method: "POST",
    body: JSON.stringify({ ...req, compId: editor.project.activeCompId }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error);
  return j;
}
export async function exportStatus(id: string) {
  const r = await fetch(`/api/export/status?id=${encodeURIComponent(id)}`);
  return r.json() as Promise<{ status: string; done: number; total: number; out: string; error?: string; notes?: string[] }>;
}
export async function cancelExport(id: string) {
  await fetch(`/api/export/cancel?id=${encodeURIComponent(id)}`, { method: "POST" });
}

// ---------- library: brand kits (ED-15) and templates (ED-16) ----------
export async function listLibrary(kind: "brand" | "template"): Promise<{ name: string; modified: number }[]> {
  const r = await fetch(`/api/library?kind=${kind}`);
  return r.ok ? r.json() : [];
}
export async function loadBrandKit(name: string): Promise<BrandKit> {
  const r = await fetch(`/api/library/item?kind=brand&name=${encodeURIComponent(name)}`);
  if (!r.ok) throw new Error("Brand kit not found");
  return r.json();
}
export async function saveBrandKit(kit: BrandKit): Promise<void> {
  const r = await fetch(`/api/library/item?kind=brand&name=${encodeURIComponent(kit.name)}`, { method: "PUT", body: JSON.stringify(kit, null, 2) });
  if (!r.ok) throw new Error((await r.json()).error);
}
export async function saveAsTemplate(name: string): Promise<void> {
  if (!(await saveProject({ version: true }))) throw new Error("Save failed");
  const r = await fetch(`/api/library/save-template?name=${encodeURIComponent(name)}&from=${encodeURIComponent(getUI().projectName)}`, { method: "POST" });
  if (!r.ok) throw new Error((await r.json()).error);
}
/** Make a new project from a template and open it. */
export async function newFromTemplate(template: string, as: string): Promise<string> {
  if (!(await leaveProject())) throw new Error("This project was changed in another window. Choose which version to keep first.");
  const r = await fetch(`/api/library/use-template?name=${encodeURIComponent(template)}&as=${encodeURIComponent(as)}`, { method: "POST" });
  if (!r.ok) throw new Error((await r.json()).error);
  const { name } = await r.json();
  await openProject(name);
  return name;
}
