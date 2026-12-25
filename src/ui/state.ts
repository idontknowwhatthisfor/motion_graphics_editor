import { useSyncExternalStore } from "react";
import { Editor, type DispatchOptions } from "../core/editor";
import type { Command } from "../core/commands";
import { lowerThirdProject } from "../core/samples";
import type { Composition, Layer, Project } from "../core/types";
import { LEVELS, type PlaybackQuality } from "./pace";

// ---------- the editor (project + history) ----------
export const editor = new Editor(lowerThirdProject());

export function useProject(): Project {
  return useSyncExternalStore((cb) => editor.subscribe(cb), () => editor.project);
}
export function useEditorRevision(): number {
  return useSyncExternalStore((cb) => editor.subscribe(cb), () => editor.revision);
}
export function activeComp(p: Project = editor.project): Composition {
  return p.compositions.find((c) => c.id === p.activeCompId) ?? p.compositions[0];
}
export function findLayer(id: string, p: Project = editor.project): Layer | undefined {
  return activeComp(p).layers.find((l) => l.id === id);
}

// ---------- UI state (not part of the project, not undoable) ----------
export type Tool = "select" | "anchor" | "pen" | "rect" | "ellipse" | "text";
export interface KeySel {
  layerId: string;
  path: string;
  kfId: string;
  /** Picked in the curve panel: only this curve (e.g. position X) moves up and down. */
  curve?: string;
}
export interface UIState {
  time: number;
  playing: boolean;
  /** Chosen in the timeline, and the share of the full resolution it plays at right now (see pace.ts). */
  playbackQuality: PlaybackQuality;
  playbackLevel: number;
  selection: string[];
  keys: KeySel[];
  tool: Tool;
  expanded: Record<string, boolean>;
  /** The curve panel. `shown` lists curve ids or property paths; null = everything animated. */
  graph: { layerId: string; path: string; focus?: string; shown: string[] | null } | null;
  /** Change set being previewed as "before". */
  previewBefore: string | null;
  toast: { text: string; kind: "info" | "error" } | null;
  dialog: null | "comp" | "newComp" | "export" | "versions" | "audit" | "brand" | "template";
  /** "home" is the startup project list; nothing is autosaved there. */
  screen: "home" | "editor";
  projectName: string;
  /** The name this session last opened or saved on disk; only that folder is moved by a rename. */
  diskName: string | null;
  saveState: "saved" | "saving" | "dirty" | "offline" | "conflict";
  /** Why saving stopped: another window changed the project, or its folder is gone. */
  conflict: "changed" | "gone";
  showReference: boolean;
  timelineZoom: number; // px per second
  /** Claude connection (CL-07). */
  claude: { agents: number; bridge: "connecting" | "up" | "down"; action: string | null; stopped: boolean };
  /** Claude asked to export; waiting for my approval. */
  exportRequest: { format: string; fps?: number; width?: number } | null;
}

function savedQuality(): PlaybackQuality {
  try {
    const q = localStorage.getItem("mge:playback");
    return q && q in LEVELS ? (q as PlaybackQuality) : "auto";
  } catch {
    return "auto"; // private mode, or not in a browser
  }
}

let ui: UIState = {
  time: 1.5,
  playing: false,
  playbackQuality: savedQuality(),
  playbackLevel: 1,
  selection: [],
  keys: [],
  tool: "select",
  expanded: {},
  graph: null,
  previewBefore: null,
  toast: null,
  dialog: null,
  screen: "home",
  projectName: "untitled",
  diskName: null,
  saveState: "saved",
  conflict: "changed",
  showReference: true,
  timelineZoom: 120,
  claude: { agents: 0, bridge: "connecting", action: null, stopped: false },
  exportRequest: null,
};
const uiListeners = new Set<() => void>();
export function getUI() {
  return ui;
}
export function setUI(patch: Partial<UIState> | ((s: UIState) => Partial<UIState>)) {
  const p = typeof patch === "function" ? patch(ui) : patch;
  ui = { ...ui, ...p };
  uiListeners.forEach((l) => l());
}
export function useUI<T>(sel: (s: UIState) => T): T {
  return useSyncExternalStore(
    (cb) => {
      uiListeners.add(cb);
      return () => uiListeners.delete(cb);
    },
    () => sel(ui),
  );
}

let toastTimer: ReturnType<typeof setTimeout> | undefined;
export function toast(text: string, kind: "info" | "error" = "info") {
  setUI({ toast: { text, kind } });
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => setUI({ toast: null }), kind === "error" ? 5000 : 2500);
}

/** Run user commands; shows errors instead of throwing. */
export function run(cmds: Command | Command[], opts: DispatchOptions = {}) {
  const r = editor.dispatch(cmds, { source: "user", ...opts });
  if (!r.ok) toast(r.error ?? "Command failed", "error");
  return r;
}

export function snapTime(t: number): number {
  const c = activeComp();
  const f = Math.round(Math.max(0, Math.min(c.duration, t)) * c.fps);
  return Math.min(f, Math.round(c.duration * c.fps) - 1) / c.fps;
}
export function setTime(t: number) {
  setUI({ time: snapTime(t) });
}



// Prune stale selection after undo/redo/rejects.
editor.subscribe(() => {
  const comp = activeComp();
  const ids = new Set(comp.layers.map((l) => l.id));
  if (ui.selection.some((id) => !ids.has(id))) setUI({ selection: ui.selection.filter((id) => ids.has(id)) });
  if (ui.time >= comp.duration) setUI({ time: snapTime(ui.time) });
  if (ui.saveState === "saved") setUI({ saveState: "dirty" });
});
