/** Font strings for the canvas and SVG, and how text is measured. */
export type MeasureText = (text: string, font: string) => number;

const GENERIC_FAMILIES = /^(serif|sans-serif|monospace|cursive|fantasy|system-ui|ui-sans-serif|ui-serif|ui-monospace|ui-rounded)$/i;
/**
 * The family list with a sans-serif fallback: a font that is not installed then
 * falls back to a sans face instead of the browser's default serif.
 */
export function withFallback(family: string): string {
  const parts = family.split(",").map((s) => s.trim()).filter(Boolean);
  return parts.some((s) => GENERIC_FAMILIES.test(s)) ? family : [...parts, "sans-serif"].join(", ");
}

export function fontString(c: { italic: boolean; weight: number; size: number; family: string }): string {
  return `${c.italic ? "italic " : ""}${c.weight} ${c.size}px ${withFallback(c.family)}`;
}
