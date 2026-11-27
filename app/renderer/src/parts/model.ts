// What the parts window draws: the overlay parts a mod put over one app's
// window (src/adapters/ui/overlay.js describes them), each at its rectangle in
// this window, in CSS pixels. The shell (app/parts.js) does the placing; this
// page only draws and reports clicks.

export type ElementType = "button" | "panel" | "text" | "label" | "toggle" | "group";

export interface PartElement {
  type: ElementType;
  key: string;
  label?: string;
  text?: string;
  title?: string;
  icon?: string;
  tone?: "primary" | "secondary" | "quiet";
  checked?: boolean;
  elements?: PartElement[];
  onClick?: unknown;
}

export interface Overlay { anchor?: string; title?: string; elements: PartElement[] }
export interface Rect { x: number; y: number; width: number; height: number }
export interface Part { id: string; overlay: Overlay; rect: Rect }

/** What a click did, by "<part id> <element key>". */
export type Outcome = { state: "running" } | { state: "done" } | { state: "failed"; error: string };

export const outcomeKey = (id: string, key: string) => `${id} ${key}`;

/** A bar (buttons in a row) unless the overlay holds a panel. */
export const isPanel = (o: Overlay) => o.elements.some((e) => e.type === "panel");

/** A part the page can draw: a rectangle and at least one element. */
export function validParts(input: unknown): Part[] {
  if (!Array.isArray(input)) return [];
  return input.filter((p): p is Part =>
    !!p && typeof p.id === "string" && !!p.rect && Number.isFinite(p.rect.x) && Number.isFinite(p.rect.width)
    && Array.isArray(p.overlay?.elements) && p.overlay.elements.length > 0);
}
