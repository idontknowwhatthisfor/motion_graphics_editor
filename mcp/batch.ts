/**
 * Prepares a `batch` tool call for the Command API. Raw commands used to go
 * straight through, so misspelt or misplaced fields were silently dropped and
 * a batch could not use an id it created. This step, all before dispatch:
 *
 * - refs: a command may carry `ref: "card"`; its new id is chosen here, and
 *   "$card" anywhere in later commands (even inside a path such as
 *   "effects.$glow.radius") becomes that id. "$card.compId" is the comp the
 *   ref lives in (for precompose, the new nested comp).
 * - compId: a command that names a layer goes to the comp holding that layer
 *   (including layers added earlier in the batch); otherwise to the batch's
 *   compId, else the active comp at that point of the batch.
 * - keys: every field must be one the command reads; unknown ones are errors.
 * - easing presets ("easeOutExpo") are accepted wherever an ease is.
 */
import type { Command } from "../src/core/commands";
import { easePreset, EASE_PRESET_NAMES, type EasePresetName } from "../src/core/easing";
import { newId } from "../src/core/id";
import type { Ease, Project } from "../src/core/types";

type Raw = Record<string, unknown> & { type: string };

const C = ["compId"];
const L = [...C, "layerId"];
const P = [...L, "path"];
/** The fields each command reads (besides type and ref). */
export const COMMAND_KEYS: Record<string, string[]> = {
  "project.rename": ["name"],
  "comp.create": ["comp", "activate", "id", "name", "width", "height", "fps", "duration", "background"],
  "comp.update": [...C, "name", "fps", "duration", "background"],
  "comp.resize": [...C, "width", "height", "mode"],
  "comp.duplicate": [...C, "name", "newId", "activate"],
  "comp.delete": C,
  "comp.setActive": C,
  "comp.precompose": [...C, "layerIds", "name", "newCompId", "newLayerId"],
  "layer.add": [...C, "layerType", "opts", "layer", "index"],
  "layer.delete": [...C, "layerIds"],
  "layer.update": [...L, "patch"],
  "layer.reorder": [...L, "toIndex"],
  "layer.duplicate": [...L, "newId"],
  "layer.split": [...L, "t", "newId"],
  "layer.shiftTime": [...C, "layerIds", "delta"],
  "layer.setVideoRole": [...L, "role"],
  "prop.set": [...P, "value", "t"],
  "prop.setKeyframes": [...P, "keyframes"],
  "prop.clearKeyframes": P,
  "prop.setExpression": [...P, "expression"],
  "keyframe.add": [...P, "t", "v", "ease"],
  "keyframe.remove": [...P, "keyframeIds"],
  "keyframe.move": [...P, "keyframeIds", "delta"],
  "keyframe.update": [...P, "keyframeId", "v", "t", "ease", "spatialIn", "spatialOut"],
  "keyframe.setEase": [...P, "keyframeIds", "ease"],
  "marker.add": [...C, "t", "label", "color", "id"],
  "marker.update": [...C, "markerId", "t", "label"],
  "marker.remove": [...C, "markerId"],
  "mask.add": [...L, "mode", "rect", "id"],
  "mask.update": [...L, "maskId", "patch"],
  "mask.remove": [...L, "maskId"],
  "geometry.add": [...L, "kind", "size", "id"],
  "geometry.remove": [...L, "geometryId"],
  "animator.add": [...L, "preset", "id", "reveal"],
  "animator.remove": [...L, "animatorId"],
  "shape.addOperator": [...L, "operator", "values"],
  "shape.removeOperator": [...L, "operator"],
  "effect.add": [...L, "kind", "index", "id"],
  "effect.update": [...L, "effectId", "enabled", "gradient", "toIndex"],
  "effect.remove": [...L, "effectId"],
  "brand.set": ["brand"],
  "template.addField": [...L, "path", "name", "id"],
  "template.updateField": [...C, "fieldId", "name"],
  "template.removeField": [...C, "fieldId"],
  "template.fill": [...C, "values"],
};

/** Where a command's new id goes when it carries a ref, and the id prefix. */
const REF_TARGET: Record<string, { set: (c: Raw, id: string) => void; prefix: string }> = {
  "layer.add": { prefix: "layer", set: (c, id) => (c.layer ? ((c.layer as Raw).id = id) : (c.opts = { ...((c.opts as object) ?? {}), id })) },
  "layer.duplicate": { prefix: "layer", set: (c, id) => (c.newId = id) },
  "layer.split": { prefix: "layer", set: (c, id) => (c.newId = id) },
  "comp.create": { prefix: "comp", set: (c, id) => (c.id = id) },
  "comp.duplicate": { prefix: "comp", set: (c, id) => (c.newId = id) },
  "comp.precompose": { prefix: "layer", set: (c, id) => (c.newLayerId = id) },
  "effect.add": { prefix: "fx", set: (c, id) => (c.id = id) },
  "animator.add": { prefix: "anim", set: (c, id) => (c.id = id) },
  "geometry.add": { prefix: "geo", set: (c, id) => (c.id = id) },
  "mask.add": { prefix: "mask", set: (c, id) => (c.id = id) },
  "marker.add": { prefix: "mk", set: (c, id) => (c.id = id) },
  "template.addField": { prefix: "field", set: (c, id) => (c.id = id) },
};

function toEase(e: unknown, where: string): Ease | unknown {
  if (typeof e === "string") {
    if (!(EASE_PRESET_NAMES as string[]).includes(e)) throw new Error(`${where}: unknown easing "${e}" (${EASE_PRESET_NAMES.join(", ")})`);
    return easePreset(e as EasePresetName);
  }
  if (e && typeof e === "object" && !("kind" in e) && "x1" in e) return { kind: "bezier", ...e };
  return e;
}

export interface PreparedBatch {
  commands: Command[];
  /** ref name -> new id (and for refs in other comps, where they live). */
  refs: Record<string, string>;
}

/**
 * @param selection the user's selection, for "selected" as a layerId
 */
export function prepareBatch(project: Project, raw: Raw[], opts: { compId?: string; selection?: string[] } = {}): PreparedBatch {
  const refs = new Map<string, { id: string; compId?: string }>();
  // Layer id -> comp id, for the project as it is plus layers this batch adds.
  const layerComp = new Map<string, string>();
  for (const c of project.compositions) for (const l of c.layers) if (!layerComp.has(l.id)) layerComp.set(l.id, c.id);
  const comps = new Set(project.compositions.map((c) => c.id));
  let active = project.activeCompId;
  if (opts.compId && !comps.has(opts.compId)) throw new Error(`Composition not found: ${opts.compId}`);

  // Pass 1: give every ref an id up front, so a ref can be used before or after its command.
  const cmds = raw.map((c) => JSON.parse(JSON.stringify(c)) as Raw);
  cmds.forEach((c, i) => {
    const where = `Command ${i + 1} (${c.type})`;
    if (c.ref === undefined) return;
    if (typeof c.ref !== "string" || !/^[A-Za-z_][\w-]*$/.test(c.ref)) throw new Error(`${where}: ref must be a name like "card1"`);
    const target = REF_TARGET[c.type];
    if (!target) throw new Error(`${where}: ref only works on commands that create something (${Object.keys(REF_TARGET).join(", ")})`);
    if (refs.has(c.ref)) throw new Error(`${where}: ref "${c.ref}" is used twice`);
    refs.set(c.ref, { id: newId(target.prefix) });
  });

  const subst = (s: string, where: string): string =>
    s.replace(/\$([A-Za-z_][\w-]*)(\.compId)?/g, (_m, name: string, comp?: string) => {
      const r = refs.get(name);
      if (!r) throw new Error(`${where}: unknown ref "$${name}" (refs: ${[...refs.keys()].map((k) => "$" + k).join(", ") || "none"})`);
      if (comp) {
        if (!r.compId) throw new Error(`${where}: "$${name}.compId" is used before the command that creates it`);
        return r.compId;
      }
      return r.id;
    });
  // User-visible words (text, names, labels, template values) are left alone:
  // "$5M" or "$USD" is not a ref.
  const WORDS = new Set(["text", "name", "label", "values"]);
  const walk = (v: unknown, where: string): unknown => {
    if (typeof v === "string") return v.includes("$") ? subst(v, where) : v;
    if (Array.isArray(v)) return v.map((x) => walk(x, where));
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, WORDS.has(k) ? x : walk(x, where)]));
    return v;
  };

  const out: Command[] = [];
  cmds.forEach((c0, i) => {
    const where = `Command ${i + 1} (${c0.type})`;
    const known = COMMAND_KEYS[c0.type];
    if (!known) throw new Error(`${where}: unknown command type. Known: ${Object.keys(COMMAND_KEYS).join(", ")}`);
    const ref = c0.ref as string | undefined;
    delete c0.ref;
    // Friendly aliases before the key check.
    if (c0.type === "layer.add") {
      const lift = Object.keys(c0).filter((k) => !known.includes(k) && k !== "type");
      if (lift.length) c0.opts = { ...((c0.opts as object) ?? {}), ...Object.fromEntries(lift.map((k) => [k, c0[k]])) };
      for (const k of lift) delete c0[k];
    }
    if (c0.type === "layer.update" && c0.patch === undefined) {
      const lift = Object.keys(c0).filter((k) => !known.includes(k) && k !== "type");
      if (lift.length) {
        c0.patch = Object.fromEntries(lift.map((k) => [k, c0[k]]));
        for (const k of lift) delete c0[k];
      }
    }
    for (const k of Object.keys(c0))
      if (k !== "type" && !known.includes(k)) throw new Error(`${where}: unknown field "${k}". ${c0.type} takes: ${known.join(", ") || "nothing"}`);

    const c = walk(c0, where) as Raw;
    if (ref) REF_TARGET[c.type].set(c, refs.get(ref)!.id);

    // "selected" -> the user's selection.
    const sel = (id: unknown) => (id === "selected" ? (opts.selection ?? []) : [id]);
    if (c.layerId === "selected") {
      const s = opts.selection ?? [];
      if (s.length !== 1) throw new Error(`${where}: "selected" needs exactly one selected layer here (${s.length} selected)`);
      c.layerId = s[0];
    }
    if (Array.isArray(c.layerIds)) c.layerIds = [...new Set(c.layerIds.flatMap(sel))];

    // Which comp: explicit, else the comp holding the named layer, else the batch default / active.
    if (c.compId === undefined && known.includes("compId")) {
      const named = typeof c.layerId === "string" ? c.layerId : Array.isArray(c.layerIds) ? (c.layerIds[0] as string) : undefined;
      const holder = named ? layerComp.get(named) : undefined;
      if (named && !holder) throw new Error(`${where}: layer "${named}" is not in any composition`);
      if (c.type !== "comp.setActive") c.compId = holder ?? opts.compId ?? active;
    }

    // Easing presets.
    if ("ease" in c && c.ease !== undefined) c.ease = toEase(c.ease, where);
    if (Array.isArray(c.keyframes)) c.keyframes = c.keyframes.map((k: Raw) => (k && k.ease !== undefined ? { ...k, ease: toEase(k.ease, where) } : k));
    if (c.type === "animator.add" && c.reveal && typeof c.reveal === "object") {
      const r = c.reveal as Raw;
      const ease = r.ease ?? r.easing;
      c.reveal = { start: r.start, duration: r.duration, ...(ease !== undefined ? { ease: toEase(ease, where) } : {}) };
    }

    // Track what this command creates, for later commands.
    const compOf = c.compId as string | undefined;
    switch (c.type) {
      case "comp.create": {
        const id = (c.id as string) ?? ((c.comp as Raw | undefined)?.id as string) ?? newId("comp");
        if (!c.id && !(c.comp as Raw | undefined)?.id) c.id = id;
        comps.add(id);
        if (c.activate !== false) active = id;
        if (ref) refs.get(ref)!.compId = id;
        break;
      }
      case "comp.duplicate": {
        const id = (c.newId as string) ?? newId("comp");
        c.newId = id;
        comps.add(id);
        if (c.activate) active = id;
        if (ref) refs.get(ref)!.compId = id;
        break;
      }
      case "comp.setActive":
        active = c.compId as string;
        break;
      case "layer.add": {
        if (!c.layer) {
          const o = (c.opts ??= {}) as Record<string, unknown>;
          o.id ??= newId("layer");
          layerComp.set(o.id as string, compOf!);
        } else {
          const l = c.layer as Raw;
          l.id ??= newId("layer");
          layerComp.set(l.id as string, compOf!);
        }
        if (ref) refs.get(ref)!.compId = compOf;
        break;
      }
      case "layer.duplicate":
      case "layer.split": {
        c.newId ??= newId("layer");
        layerComp.set(c.newId as string, compOf!);
        if (ref) refs.get(ref)!.compId = compOf;
        break;
      }
      case "comp.precompose": {
        c.newCompId ??= newId("comp");
        c.newLayerId ??= newId("layer");
        comps.add(c.newCompId as string);
        for (const id of (c.layerIds as string[]) ?? []) layerComp.set(id, c.newCompId as string);
        layerComp.set(c.newLayerId as string, compOf!);
        if (ref) refs.get(ref)!.compId = c.newCompId as string;
        break;
      }
      default:
        if (ref) refs.get(ref)!.compId = compOf;
    }
    out.push(c as unknown as Command);
  });
  return { commands: out, refs: Object.fromEntries([...refs].map(([k, v]) => [k, v.id])) };
}
