/**
 * Runtime bundled into every compiled composition (window.MGE). It is the
 * same evaluator + renderer the editor uses, so exports match the preview.
 */
import { evaluateComposition } from "../core/evaluate";
import type { Project } from "../core/types";
import { SvgRenderer } from "../render/renderer";

export { capture } from "./capture";

export function mount(project: Project, compId: string, container: Element) {
  const comp = project.compositions.find((c) => c.id === compId) ?? project.compositions[0];
  const renderer = new SvgRenderer(container);
  let last = -1;
  return {
    comp,
    /** From now on, draw for an export with this many pixels per comp pixel (capture.ts). */
    forExport(density: number) {
      renderer.options = { density };
      last = -1;
    },
    /** Draw time t. Returns false when the picture stays exactly as it was. */
    seek(t: number): boolean {
      if (t === last) return false;
      last = t;
      return renderer.render(evaluateComposition(project, comp, t, { includeReference: false }));
    },
  };
}
