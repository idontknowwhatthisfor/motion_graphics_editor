import { PROJECT_FORMAT, PROJECT_FORMAT_VERSION, type Project } from "./types";

export class ProjectFormatError extends Error {}

/**
 * Parse and lightly validate a project file. Older versions are migrated
 * here (see PROJECT_FORMAT_VERSION); newer versions are refused rather than silently damaged.
 */
export function parseProject(json: string | unknown): Project {
  const raw = typeof json === "string" ? JSON.parse(json) : json;
  if (!raw || typeof raw !== "object") throw new ProjectFormatError("Project file is not an object");
  const p = raw as Partial<Project>;
  if (p.format !== PROJECT_FORMAT) throw new ProjectFormatError(`Not a project file (format=${String(p.format)})`);
  if (typeof p.version !== "number") throw new ProjectFormatError("Missing version");
  if (p.version > PROJECT_FORMAT_VERSION)
    throw new ProjectFormatError(`Project version ${p.version} is newer than this editor (${PROJECT_FORMAT_VERSION})`);
  if (!Array.isArray(p.compositions) || p.compositions.length === 0) throw new ProjectFormatError("No compositions");
  // 1 -> 2: ellipse paths now start at 12 o'clock clockwise; old ones keep their path.
  if (p.version < 2)
    for (const c of p.compositions)
      for (const l of c.layers ?? [])
        if (l.type === "shape") for (const g of l.geometry ?? []) if (g.kind === "ellipse") g.legacyPath = true;
  p.version = PROJECT_FORMAT_VERSION;
  for (const c of p.compositions) {
    if (!Array.isArray(c.layers)) throw new ProjectFormatError(`Composition ${c.id} has no layers array`);
    c.markers ??= [];
    for (const l of c.layers) {
      l.masks ??= [];
      l.matte ??= null;
      l.parentId ??= null;
      l.effects ??= [];
    }
  }
  p.assets ??= [];
  p.settings ??= { permissionMode: "ask" };
  if (!p.compositions.some((c) => c.id === p.activeCompId)) p.activeCompId = p.compositions[0].id;
  return p as Project;
}

export function serializeProject(p: Project): string {
  return JSON.stringify(p, null, 2);
}

/** What Claude is told while the editor shows the Projects screen (no project open). */
export const NO_PROJECT_OPEN =
  "No project is open: the editor is showing the Projects screen. Ask the user to open a project or create one there, then try again.";

/** Why an edit was refused after the user opened another project. */
export function projectSwitched(expected: string, open: string | undefined) {
  return open
    ? `The editor now has "${open}" open, not "${expected}" (the user switched projects). Nothing was changed. To keep working on "${expected}", call get_project with open: "${expected}"; to work on "${open}", call begin_change_set.`
    : `No project is open now (the user left "${expected}"). Call get_project with open: "${expected}" to reopen it.`;
}

/** Claude may not switch projects while a change set waits: the switch would drop its review. */
export const SWITCH_BLOCKED =
  "A Claude change set in this project is still open or waiting for review; switching projects would drop that review. Call submit_change_set, then ask the user to keep or reject it, before switching.";
